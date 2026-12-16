// Mirrors PublicJob in packages/shared (kept separate so the browser bundle
// never pulls in the AWS SDK).
export type JobStatus = "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED";

export interface Job {
  jobId: string;
  fileName: string;
  contentType: "application/pdf" | "image/png" | "image/jpeg";
  status: JobStatus;
  sizeBytes?: number;
  attempts: number;
  queuedAt?: string;
  createdAt: string;
  updatedAt: string;
  outputKey?: string;
  error?: string;
  failureStage?: "validation" | "processing";
  result?: {
    width?: number;
    height?: number;
    format?: string;
    pageCount?: number;
    title?: string;
    author?: string;
  };
}
