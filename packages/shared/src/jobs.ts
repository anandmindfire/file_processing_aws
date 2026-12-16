import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import type { SupportedContentType } from "./files.js";
import { allowedPreviousStatuses, type JobStatus } from "./status.js";

/**
 * DynamoDB single-table layout
 *
 *   pk              = FILE#<jobId>       (partition key, one item per job)
 *   gsi1pk          = JOBS               (constant: groups all jobs)
 *   gsi1sk          = <createdAt ISO>    (sorts by time)
 *
 * GSI "gsi1" answers "show me the most recent jobs" with one Query,
 * ScanIndexForward=false. A single constant partition is fine for an
 * assignment-sized app; at scale you'd shard it (JOBS#<day>).
 */
export const JOBS_GSI = "gsi1";
export const jobPk = (jobId: string) => `FILE#${jobId}`;

export type FailureStage = "validation" | "processing";

export interface JobResult {
  /** images */
  width?: number;
  height?: number;
  format?: string;
  /** pdfs */
  pageCount?: number;
  title?: string;
  author?: string;
  subject?: string;
  creator?: string;
  producer?: string;
  creationDate?: string;
  modificationDate?: string;
}

export interface Job {
  pk: string;
  jobId: string;
  fileName: string;
  contentType: SupportedContentType;
  status: JobStatus;
  inputKey: string;
  outputKey?: string;
  sizeBytes?: number;
  attempts: number;
  result?: JobResult;
  error?: string;
  failureStage?: FailureStage;
  queuedAt?: string;
  createdAt: string;
  updatedAt: string;
  gsi1pk: "JOBS";
  gsi1sk: string;
}

/** Shape returned to the dashboard (internal keys removed). */
export type PublicJob = Omit<Job, "pk" | "gsi1pk" | "gsi1sk">;

export function toPublicJob(job: Job): PublicJob {
  const { pk: _pk, gsi1pk: _g1, gsi1sk: _g2, ...rest } = job;
  return rest;
}

/**
 * Matched by name, not instanceof: the Lambda uses the SDK provided by the
 * runtime, and two copies of a class make instanceof unreliable.
 */
function isConditionFailure(err: unknown): boolean {
  return err instanceof Error && err.name === "ConditionalCheckFailedException";
}

export class TransitionRejectedError extends Error {
  constructor(jobId: string, to: JobStatus) {
    super(`Job ${jobId} cannot move to ${to} from its current status`);
    this.name = "TransitionRejectedError";
  }
}

export interface TransitionOptions {
  to: JobStatus;
  /** Attributes to SET alongside the status. */
  set?: Record<string, unknown>;
  /** Attributes to REMOVE (e.g. clear `error` on retry). */
  remove?: string[];
  /** Increment the attempts counter. */
  incrementAttempts?: boolean;
}

export class JobRepository {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async create(input: {
    jobId: string;
    fileName: string;
    contentType: SupportedContentType;
    inputKey: string;
  }): Promise<Job> {
    const now = new Date().toISOString();
    const job: Job = {
      pk: jobPk(input.jobId),
      jobId: input.jobId,
      fileName: input.fileName,
      contentType: input.contentType,
      inputKey: input.inputKey,
      status: "PENDING",
      attempts: 0,
      createdAt: now,
      updatedAt: now,
      gsi1pk: "JOBS",
      gsi1sk: now,
    };
    await this.db.send(
      new PutCommand({
        TableName: this.tableName,
        Item: job,
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
    return job;
  }

  async get(jobId: string): Promise<Job | undefined> {
    const out = await this.db.send(
      new GetCommand({ TableName: this.tableName, Key: { pk: jobPk(jobId) }, ConsistentRead: true }),
    );
    return out.Item as Job | undefined;
  }

  async listRecent(limit = 25): Promise<Job[]> {
    const out = await this.db.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: JOBS_GSI,
        KeyConditionExpression: "gsi1pk = :p",
        ExpressionAttributeValues: { ":p": "JOBS" },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return (out.Items ?? []) as Job[];
  }

  /**
   * Move a job to a new status, but only from a status the state machine
   * allows. Throws TransitionRejectedError if the condition fails, which
   * callers use for idempotency ("someone already did this").
   */
  async transition(jobId: string, options: TransitionOptions): Promise<Job> {
    const from = allowedPreviousStatuses(options.to);
    const names: Record<string, string> = { "#status": "status", "#updatedAt": "updatedAt" };
    const values: Record<string, unknown> = { ":to": options.to, ":now": new Date().toISOString() };
    const sets = ["#status = :to", "#updatedAt = :now"];

    for (const [i, [field, value]] of Object.entries(options.set ?? {}).entries()) {
      names[`#s${i}`] = field;
      values[`:s${i}`] = value;
      sets.push(`#s${i} = :s${i}`);
    }
    if (options.incrementAttempts) {
      names["#attempts"] = "attempts";
      values[":one"] = 1;
      sets.push("#attempts = #attempts + :one");
    }
    const fromPlaceholders = from.map((status, i) => {
      values[`:f${i}`] = status;
      return `:f${i}`;
    });
    const removes = (options.remove ?? []).map((field, i) => {
      names[`#r${i}`] = field;
      return `#r${i}`;
    });

    const update = `SET ${sets.join(", ")}${removes.length ? ` REMOVE ${removes.join(", ")}` : ""}`;

    try {
      const out = await this.db.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: jobPk(jobId) },
          UpdateExpression: update,
          ConditionExpression: `attribute_exists(pk) AND #status IN (${fromPlaceholders.join(", ")})`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: "ALL_NEW",
        }),
      );
      return out.Attributes as Job;
    } catch (err) {
      if (isConditionFailure(err)) throw new TransitionRejectedError(jobId, options.to);
      throw err;
    }
  }

  /**
   * Record that the upload was seen and queued, exactly once. EventBridge can
   * deliver the same S3 event twice; only the first call wins.
   */
  async markQueued(jobId: string, sizeBytes: number): Promise<boolean> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: jobPk(jobId) },
          UpdateExpression: "SET queuedAt = :now, sizeBytes = :size, updatedAt = :now",
          ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(queuedAt) AND #status = :pending",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":now": new Date().toISOString(), ":size": sizeBytes, ":pending": "PENDING" },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }
}
