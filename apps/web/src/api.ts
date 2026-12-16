import type { Job } from "./types";

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.message ?? `Request failed (${res.status})`);
  return body as T;
}

export const listJobs = () => request<{ jobs: Job[] }>("/api/jobs?limit=50").then((r) => r.jobs);

export const retryJob = (jobId: string) =>
  request<{ job: Job }>(`/api/jobs/${jobId}/retry`, { method: "POST", body: "{}" }).then((r) => r.job);

export const getDownloadUrl = (jobId: string) =>
  request<{ url: string; fileName: string }>(`/api/jobs/${jobId}/download`);

interface CreateUploadResponse {
  job: Job;
  upload: { url: string; method: "PUT"; headers: Record<string, string> };
}

/**
 * Two steps:
 *  1. Ask the API for a presigned URL (JSON only).
 *  2. PUT the bytes straight to S3. XHR instead of fetch so we can show progress.
 */
export async function uploadFile(file: File, onProgress: (fraction: number) => void): Promise<Job> {
  const { job, upload } = await request<CreateUploadResponse>("/api/uploads", {
    method: "POST",
    body: JSON.stringify({ fileName: file.name, contentType: file.type, sizeBytes: file.size }),
  });

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(upload.method, upload.url);
    for (const [name, value] of Object.entries(upload.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new ApiError(xhr.status, `Storage refused the upload (${xhr.status}).`));
    xhr.onerror = () => reject(new ApiError(0, "The upload could not reach storage. Check S3 CORS settings."));
    xhr.send(file);
  });
  return job;
}
