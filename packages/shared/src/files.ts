/**
 * File rules shared by the API (checks the request) and the ingest Lambda
 * (checks the bytes that actually landed in S3).
 */
export const SUPPORTED_TYPES = {
  "application/pdf": { kind: "pdf", extensions: [".pdf"] },
  "image/png": { kind: "image", extensions: [".png"] },
  "image/jpeg": { kind: "image", extensions: [".jpg", ".jpeg"] },
} as const;

export type SupportedContentType = keyof typeof SUPPORTED_TYPES;
export type FileKind = (typeof SUPPORTED_TYPES)[SupportedContentType]["kind"];

export const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB

export function isSupportedContentType(value: string): value is SupportedContentType {
  return Object.prototype.hasOwnProperty.call(SUPPORTED_TYPES, value);
}

export function kindOf(contentType: SupportedContentType): FileKind {
  return SUPPORTED_TYPES[contentType].kind;
}

/** Keep only safe characters so the name is usable as part of an S3 key. */
export function sanitizeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "file";
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/_+/g, "_").slice(0, 120);
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned : "file";
}

export const UPLOAD_PREFIX = "uploads/";
export const OUTPUT_PREFIX = "outputs/";

/** uploads/<jobId>/<fileName> — the jobId is recoverable from the key alone. */
export function uploadKey(jobId: string, fileName: string): string {
  return `${UPLOAD_PREFIX}${jobId}/${sanitizeFileName(fileName)}`;
}

/** Deterministic output keys make reprocessing idempotent: a retry overwrites, never duplicates. */
export function outputKey(jobId: string, kind: FileKind): string {
  return kind === "image" ? `${OUTPUT_PREFIX}${jobId}/thumbnail.png` : `${OUTPUT_PREFIX}${jobId}/metadata.json`;
}

const UPLOAD_KEY_PATTERN = /^uploads\/([0-9a-f-]{36})\/[^/]+$/;

export function jobIdFromUploadKey(key: string): string | undefined {
  return UPLOAD_KEY_PATTERN.exec(key)?.[1];
}

/** Detect the real type from the first bytes ("magic numbers"), not from the name. */
export function sniffContentType(head: Uint8Array): SupportedContentType | undefined {
  const starts = (sig: number[]) => sig.every((byte, i) => head[i] === byte);
  if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf"; // %PDF-
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  return undefined;
}
