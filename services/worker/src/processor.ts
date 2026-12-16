import { GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import {
  TransitionRejectedError,
  kindOf,
  outputKey,
  type JobMessage,
  type JobRepository,
  type Logger,
} from "@fpp/shared";
import { makeThumbnail } from "./processors/image.js";
import { readPdfMetadata } from "./processors/pdf.js";
import type { WorkerConfig } from "./config.js";

/**
 * What the poller should do with the SQS message afterwards:
 *  - ack:         delete it (done, or nothing left to do)
 *  - retry:       leave it; make it visible again after a backoff
 *  - dead-letter: final attempt failed; make it visible now so SQS moves it to the DLQ
 */
export type Outcome = "ack" | "retry" | "dead-letter";

export interface ProcessorDeps {
  config: WorkerConfig;
  jobs: JobRepository;
  s3: S3Client;
}

/**
 * Idempotent job handler. SQS is at-least-once, so the same message can arrive
 * twice, or after a worker crashed halfway. Safe because:
 *  1. COMPLETED/FAILED jobs are skipped (duplicate or stale delivery).
 *  2. Claiming uses a conditional update (PENDING|PROCESSING -> PROCESSING).
 *  3. Output keys are deterministic, so redoing the work overwrites the same object.
 *  4. COMPLETED is written last; the message is deleted only after that.
 */
export async function processJob(
  deps: ProcessorDeps,
  message: JobMessage,
  receiveCount: number,
  log: Logger,
): Promise<Outcome> {
  const job = await deps.jobs.get(message.jobId);
  if (!job) {
    log.warn("job row not found, dropping message");
    return "ack";
  }
  if (job.status === "COMPLETED") {
    log.info("job already completed, duplicate delivery ignored");
    return "ack";
  }
  if (job.status === "FAILED") {
    log.info("job already failed, stale message ignored");
    return "ack";
  }

  try {
    await deps.jobs.transition(job.jobId, { to: "PROCESSING", incrementAttempts: true });
  } catch (err) {
    if (err instanceof TransitionRejectedError) {
      log.info("job changed status before it could be claimed, skipping");
      return "ack";
    }
    throw err;
  }
  log.info({ receiveCount, source: message.source }, "processing started");
  const startedAt = Date.now();

  try {
    const object = await deps.s3.send(new GetObjectCommand({ Bucket: message.bucket, Key: message.key }));
    const input = Buffer.from(await object.Body!.transformToByteArray());

    const kind = kindOf(message.contentType);
    const output =
      kind === "image" ? await makeThumbnail(input, deps.config.thumbnailSize) : await readPdfMetadata(input);
    const key = outputKey(job.jobId, kind);

    await deps.s3.send(
      new PutObjectCommand({
        Bucket: deps.config.bucketName,
        Key: key,
        Body: output.body,
        ContentType: kind === "image" ? "image/png" : "application/json",
      }),
    );

    await deps.jobs.transition(job.jobId, { to: "COMPLETED", set: { outputKey: key, result: output.result } });
    log.info({ outputKey: key, durationMs: Date.now() - startedAt, result: output.result }, "processing completed");
    return "ack";
  } catch (err) {
    const finalAttempt = receiveCount >= deps.config.maxReceives;
    const reason = err instanceof Error ? err.message : String(err);
    log.error({ err, receiveCount, finalAttempt, durationMs: Date.now() - startedAt }, "processing failed");

    if (!finalAttempt) return "retry";

    try {
      await deps.jobs.transition(job.jobId, {
        to: "FAILED",
        set: { error: `Could not process the file: ${reason}`.slice(0, 500), failureStage: "processing" },
      });
    } catch (updateErr) {
      log.error({ err: updateErr }, "could not mark job FAILED");
    }
    log.warn("final attempt failed, message will move to the dead-letter queue");
    return "dead-letter";
  }
}
