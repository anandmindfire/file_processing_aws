import type { EventBridgeEvent } from "aws-lambda";
import { GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  JobRepository,
  TransitionRejectedError,
  createDocClient,
  createLogger,
  createS3Client,
  createSqsClient,
  intEnv,
  jobIdFromUploadKey,
  requireEnv,
  sniffContentType,
  type JobMessage,
  type Logger,
} from "@fpp/shared";

/** The "detail" of an S3 "Object Created" event delivered by EventBridge. */
interface S3ObjectCreatedDetail {
  bucket: { name: string };
  object: { key: string; size?: number; etag?: string };
  reason?: string;
}

// Created once per container and reused across invocations (cold start only).
const logger = createLogger("ingest-lambda");
const s3 = createS3Client();
const sqs = createSqsClient();
const jobs = new JobRepository(createDocClient(), requireEnv("TABLE_NAME"));
const QUEUE_URL = requireEnv("QUEUE_URL");
const MAX_UPLOAD_BYTES = intEnv("MAX_UPLOAD_BYTES", DEFAULT_MAX_UPLOAD_BYTES);

/**
 * Triggered by EventBridge for every new object under uploads/.
 * Short glue work only: check the file is what it claims to be, then queue it.
 * Heavy processing belongs to the ECS worker.
 *
 * Throwing makes the invocation count as an error (CloudWatch alarm) and lets
 * EventBridge retry it. Deliberate rejections (bad file) do NOT throw.
 */
export async function handler(event: EventBridgeEvent<"Object Created", S3ObjectCreatedDetail>): Promise<void> {
  const bucket = event.detail.bucket.name;
  const key = event.detail.object.key;
  const jobId = jobIdFromUploadKey(key);

  if (!jobId) {
    logger.warn({ bucket, key, eventId: event.id }, "object is not a job upload, ignoring");
    return;
  }
  const log = logger.child({ jobId, key, eventId: event.id });
  log.info("upload received");

  const job = await jobs.get(jobId);
  if (!job) {
    log.warn("no job row for this upload, ignoring");
    return;
  }
  if (job.status !== "PENDING" || job.queuedAt) {
    log.info({ status: job.status }, "upload already handled, duplicate event ignored");
    return;
  }

  const problem = await validate(bucket, key, job.contentType, log);
  if (problem) {
    await reject(jobId, problem, log);
    return;
  }

  const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  const message: JobMessage = { jobId, bucket, key, contentType: job.contentType, source: "ingest" };

  // Send first, then record. A crash in between causes at most a duplicate
  // message, which the worker ignores. The opposite order could lose the job.
  await sqs.send(new SendMessageCommand({ QueueUrl: QUEUE_URL, MessageBody: JSON.stringify(message) }));
  await jobs.markQueued(jobId, head.ContentLength ?? 0);
  log.info({ sizeBytes: head.ContentLength }, "job queued");
}

/** Returns a user-facing reason if the object is not acceptable. */
async function validate(bucket: string, key: string, claimedType: string, log: Logger): Promise<string | undefined> {
  const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  const size = head.ContentLength ?? 0;
  if (size === 0) return "The file is empty.";
  if (size > MAX_UPLOAD_BYTES) {
    return `The file is ${(size / 1024 / 1024).toFixed(1)} MB; the limit is ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`;
  }

  // Read only the first 16 bytes: enough for the magic number, cheap and fast.
  const first = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: "bytes=0-15" }));
  const headBytes = await first.Body!.transformToByteArray();
  const actual = sniffContentType(headBytes);
  log.info({ size, claimedType, detectedType: actual }, "upload checked");

  if (!actual) return "The file is not a PDF, PNG or JPG.";
  if (actual !== claimedType) return `The file content is ${actual}, but it was uploaded as ${claimedType}.`;
  return undefined;
}

async function reject(jobId: string, reason: string, log: Logger): Promise<void> {
  try {
    await jobs.transition(jobId, { to: "FAILED", set: { error: reason, failureStage: "validation" } });
    log.warn({ reason }, "upload rejected");
  } catch (err) {
    if (err instanceof TransitionRejectedError) {
      log.info("job already moved on, rejection skipped");
      return;
    }
    throw err;
  }
}
