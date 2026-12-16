import { intEnv, requireEnv } from "@fpp/shared";

export interface WorkerConfig {
  queueUrl: string;
  bucketName: string;
  tableName: string;
  /** Must match the queue's redrive maxReceiveCount (3). */
  maxReceives: number;
  /** Messages handled in parallel per task. */
  concurrency: number;
  thumbnailSize: number;
  /** Base delay before a failed message becomes visible again (doubles each attempt). */
  retryBackoffSeconds: number;
}

export function loadConfig(): WorkerConfig {
  return {
    queueUrl: requireEnv("QUEUE_URL"),
    bucketName: requireEnv("BUCKET_NAME"),
    tableName: requireEnv("TABLE_NAME"),
    maxReceives: intEnv("MAX_RECEIVES", 3),
    concurrency: intEnv("WORKER_CONCURRENCY", 2),
    thumbnailSize: intEnv("THUMBNAIL_SIZE", 256),
    retryBackoffSeconds: intEnv("RETRY_BACKOFF_SECONDS", 10),
  };
}
