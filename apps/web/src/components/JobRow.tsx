import { useState } from "react";
import { getDownloadUrl, retryJob } from "../api";
import { formatBytes, kindLabel, timeAgo } from "../format";
import type { Job } from "../types";
import { StatusTrack } from "./StatusTrack";

export function JobRow({ job, onChanged }: { job: Job; onChanged: (job: Job) => void }) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  async function download() {
    setBusy(true);
    setActionError(null);
    try {
      const { url } = await getDownloadUrl(job.jobId);
      window.location.assign(url); // presigned GET with Content-Disposition: attachment
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Download failed");
    } finally {
      setBusy(false);
    }
  }

  async function retry() {
    setBusy(true);
    setActionError(null);
    try {
      onChanged(await retryJob(job.jobId));
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Retry failed");
    } finally {
      setBusy(false);
    }
  }

  const canRetry = job.status === "FAILED" && job.failureStage !== "validation";

  return (
    <li className={`job job--${job.status.toLowerCase()}`}>
      <div className="job__file">
        <span className="job__kind">{kindLabel(job.contentType)}</span>
        <div>
          <p className="job__name" title={job.fileName}>
            {job.fileName}
          </p>
          <p className="job__meta">
            <time dateTime={job.createdAt}>{timeAgo(job.createdAt)}</time>
            {job.sizeBytes ? <span>{formatBytes(job.sizeBytes)}</span> : null}
            {job.attempts > 1 ? <span>attempt {job.attempts}</span> : null}
          </p>
        </div>
      </div>

      <StatusTrack status={job.status} failedAt={job.failureStage} />

      <div className="job__outcome">
        {job.status === "COMPLETED" && <Result job={job} />}
        {job.status === "FAILED" && <p className="job__error">{job.error ?? "Processing failed."}</p>}
        {actionError && <p className="job__error" role="alert">{actionError}</p>}
      </div>

      <div className="job__actions">
        {job.status === "COMPLETED" && (
          <button className="button button--primary" onClick={download} disabled={busy}>
            {job.contentType === "application/pdf" ? "Download metadata" : "Download thumbnail"}
          </button>
        )}
        {canRetry && (
          <button className="button" onClick={retry} disabled={busy}>
            Retry
          </button>
        )}
      </div>
    </li>
  );
}

function Result({ job }: { job: Job }) {
  const r = job.result ?? {};
  if (job.contentType === "application/pdf") {
    return (
      <p className="job__result">
        {r.pageCount} {r.pageCount === 1 ? "page" : "pages"}
        {r.title ? `, "${r.title}"` : ""}
      </p>
    );
  }
  return (
    <p className="job__result">
      {r.width} × {r.height} px, thumbnail ready
    </p>
  );
}
