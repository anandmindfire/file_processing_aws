/**
 * Job status state machine.
 *
 *   PENDING ──► PROCESSING ──► COMPLETED
 *      │            │  ▲
 *      │            ▼  │ (redelivery after a crash)
 *      └────────► FAILED ──► PENDING   (user clicks "Retry")
 *
 * DynamoDB enforces this with a ConditionExpression on every update, so two
 * racing writers can never move a job backwards (e.g. a slow duplicate
 * delivery can't flip COMPLETED back to PROCESSING).
 */
export const JOB_STATUSES = ["PENDING", "PROCESSING", "COMPLETED", "FAILED"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

const ALLOWED_FROM: Record<JobStatus, readonly JobStatus[]> = {
  // Only a retry of a failed job goes back to PENDING.
  PENDING: ["FAILED"],
  // A redelivered SQS message may find the job already PROCESSING (the first
  // worker died mid-job). Re-claiming it is allowed and counted in `attempts`.
  PROCESSING: ["PENDING", "PROCESSING"],
  COMPLETED: ["PROCESSING"],
  // Validation failures happen before processing starts.
  FAILED: ["PENDING", "PROCESSING"],
};

export function allowedPreviousStatuses(to: JobStatus): readonly JobStatus[] {
  return ALLOWED_FROM[to];
}

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return ALLOWED_FROM[to].includes(from);
}
