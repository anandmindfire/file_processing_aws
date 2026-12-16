import type { JobStatus } from "../types";

const STAGES = ["Queued", "Processing", "Done"] as const;

/**
 * Three-stage track. The position encodes how far the job got; colour encodes
 * outcome. A failed job stops at the stage where it failed.
 */
export function StatusTrack({ status, failedAt }: { status: JobStatus; failedAt?: "validation" | "processing" }) {
  const reached = status === "PENDING" ? 0 : status === "PROCESSING" ? 1 : status === "COMPLETED" ? 2 : failedAt === "validation" ? 0 : 1;

  return (
    <ol className={`track track--${status.toLowerCase()}`} aria-label={`Status: ${label(status)}`}>
      {STAGES.map((stage, i) => {
        const state = i < reached ? "past" : i === reached ? "current" : "future";
        return (
          <li key={stage} className={`track__stage track__stage--${state}`}>
            <span className="track__bar" aria-hidden="true" />
            <span className="track__label">{i === reached && status === "FAILED" ? "Failed" : stage}</span>
          </li>
        );
      })}
    </ol>
  );
}

export function label(status: JobStatus): string {
  return { PENDING: "Queued", PROCESSING: "Processing", COMPLETED: "Done", FAILED: "Failed" }[status];
}
