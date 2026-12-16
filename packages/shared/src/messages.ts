import { isSupportedContentType, type SupportedContentType } from "./files.js";

/** The body of every message on the job queue. */
export interface JobMessage {
  jobId: string;
  bucket: string;
  key: string;
  contentType: SupportedContentType;
  /** "ingest" (Lambda after upload) or "retry" (user clicked Retry). */
  source: "ingest" | "retry";
}

export function parseJobMessage(body: string | undefined): JobMessage {
  if (!body) throw new Error("Empty message body");
  const data = JSON.parse(body) as Partial<JobMessage>;
  if (
    typeof data.jobId !== "string" ||
    typeof data.bucket !== "string" ||
    typeof data.key !== "string" ||
    typeof data.contentType !== "string" ||
    !isSupportedContentType(data.contentType)
  ) {
    throw new Error("Malformed job message");
  }
  return {
    jobId: data.jobId,
    bucket: data.bucket,
    key: data.key,
    contentType: data.contentType,
    source: data.source === "retry" ? "retry" : "ingest",
  };
}
