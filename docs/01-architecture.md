# 01 Architecture

This document follows one file from the moment you pick it in the browser until you download the result, then explains the pieces that make the flow reliable: the data model, the status state machine, idempotency, retries and the dead-letter queue.

## The flow, step by step

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant API as API (ECS)
  participant DB as DynamoDB
  participant S3 as S3 data bucket
  participant EB as EventBridge
  participant L as Ingest Lambda
  participant Q as SQS jobs
  participant W as Worker (ECS)

  B->>API: POST /api/uploads {fileName, contentType, sizeBytes}
  API->>DB: PutItem FILE#id, status PENDING
  API-->>B: 201 {job, upload.url (presigned PUT, 5 min)}
  B->>S3: PUT uploads/<jobId>/<name> (bytes go here, never via the API)
  S3->>EB: "Object Created" event
  EB->>L: invoke (rule: bucket name + uploads/ prefix)
  L->>S3: HeadObject + GetObject bytes 0-15
  alt file is bad (empty, too big, wrong magic bytes)
    L->>DB: status FAILED, failureStage "validation"
  else file is fine
    L->>Q: SendMessage {jobId, bucket, key, contentType}
    L->>DB: set queuedAt, sizeBytes
  end
  loop long poll (20 s)
    W->>Q: ReceiveMessage
  end
  W->>DB: PENDING -> PROCESSING (conditional), attempts + 1
  W->>S3: GetObject upload
  W->>S3: PutObject outputs/<jobId>/thumbnail.png or metadata.json
  W->>DB: PROCESSING -> COMPLETED, outputKey, result
  W->>Q: DeleteMessage
  B->>API: GET /api/jobs (every 2.5 s)
  B->>API: GET /api/jobs/:id/download
  API-->>B: presigned GET URL
  B->>S3: GET output
```

**Step 1, ask for an upload.** The dashboard sends only the file's name, type and size to `POST /api/uploads`. The API rejects unsupported types (415) and files over 10 MB (413) right away. Otherwise it generates a UUID `jobId`, writes the job row with status `PENDING`, and returns a presigned PUT URL valid for five minutes. Writing the row before the upload matters: when the S3 event arrives later, the Lambda always finds a row to update.

**Step 2, upload to S3.** The browser PUTs the bytes directly to S3 using the presigned URL. The signature covers `Content-Type`, so the browser must send exactly the type it declared. The API has a 16 KB request body limit, which makes "the API never handles file bytes" a hard guarantee rather than a convention. The key is `uploads/<jobId>/<sanitised name>`, so the `jobId` can be recovered from the key alone.

**Step 3, S3 emits an event.** The bucket has EventBridge notifications turned on. Every new object produces an `Object Created` event on the default event bus. A rule filters on the bucket name and the `uploads/` prefix, so the worker's own writes to `outputs/` never trigger anything.

**Step 4, the Lambda validates.** The ingest Lambda checks what actually landed, because the browser's claims can be wrong or false. It reads the object's size with `HeadObject` and only the first 16 bytes with a ranged `GetObject`, then compares the file's magic number (`%PDF-`, the PNG signature, or `FF D8 FF` for JPEG) with the declared type. A bad file is marked `FAILED` with `failureStage: "validation"` and goes no further. This is a deliberate rejection, so the Lambda does not throw, and the Lambda error alarm stays quiet.

**Step 5, queue the job.** For a good file, the Lambda sends a message to the jobs queue and then records `queuedAt`. The order is intentional: if the Lambda crashed between the two calls, the worst case is a duplicate message, which the worker ignores. The reverse order could record the job as queued without a message ever being sent.

**Step 6, the worker processes.** The worker long-polls SQS (20-second waits, which is cheap and responsive). For each message it claims the job with a conditional update to `PROCESSING`, downloads the upload, runs `sharp` (images: thumbnail that fits 256 × 256, EXIF rotation respected) or `pdf-lib` (PDFs: page count, title, author, dates, page sizes), writes the output to a deterministic key, marks the job `COMPLETED`, and only then deletes the message.

**Step 7, the dashboard sees it.** The dashboard polls `GET /api/jobs` every 2.5 seconds (pausing while the tab is hidden). When the user clicks download, the API returns a presigned GET with `Content-Disposition: attachment`, so the browser downloads directly from S3.

## Why each component is there

| Component | Its one job | Why this service |
| --- | --- | --- |
| CloudFront | One HTTPS domain for the app and `/api/*` | Serves the React build from a private bucket via Origin Access Control, and routes `/api/*` to the ALB on the same origin, so there is no CORS for the API and no mixed content |
| S3 web bucket | Holds the built React app | Private; only CloudFront can read it |
| ALB | Entry point for the API | Health checks on `/health`, spreads traffic over tasks in two AZs |
| API on ECS Fargate | A long-running HTTP server | Servers belong on ECS, not Lambda |
| DynamoDB | Job status | Single-key lookups and one "recent jobs" query; conditional writes enforce the state machine |
| S3 data bucket | `uploads/` and `outputs/` | Presigned URLs keep bytes off the API; lifecycle rules expire test files after 7 days |
| EventBridge | Routes S3 events | More consumers (virus scan, analytics) can be added later as extra rules without touching the bucket |
| Ingest Lambda | Short validation glue | Takes milliseconds, event-triggered, pay per invocation |
| SQS + DLQ | Durable job queue | Buffers bursts, retries automatically, isolates poison messages |
| Worker on ECS Fargate | CPU-heavy processing | No 15-minute limit, no per-invocation cost, `sharp` native binaries in a normal container |
| Secrets Manager | Non-public config | `ADMIN_TOKEN` for the ops endpoint and the CloudFront-to-ALB shared header |
| CloudWatch | Logs, metrics, alarms | One-week log retention; alarms on DLQ depth and Lambda errors |

## Data model

One DynamoDB table, one item per job.

| Attribute | Example | Notes |
| --- | --- | --- |
| `pk` | `FILE#3f8a2b1c-...` | Partition key |
| `jobId` | `3f8a2b1c-...` | UUID v4 |
| `fileName` | `holiday_photo.png` | Sanitised |
| `contentType` | `image/png` | Declared by the browser, verified by the Lambda |
| `status` | `PENDING` / `PROCESSING` / `COMPLETED` / `FAILED` | Guarded by the state machine |
| `inputKey` | `uploads/<jobId>/holiday_photo.png` | |
| `outputKey` | `outputs/<jobId>/thumbnail.png` | Set on completion |
| `sizeBytes` | `482113` | Real size, set by the Lambda |
| `attempts` | `1` | Incremented each time a worker claims the job |
| `result` | `{ "width": 1600, "height": 1000 }` or `{ "pageCount": 3, "title": "..." }` | |
| `error`, `failureStage` | `"validation"` or `"processing"` | Set on failure, cleared on retry |
| `queuedAt` | ISO time | Makes the Lambda idempotent |
| `createdAt`, `updatedAt` | ISO time | |
| `gsi1pk`, `gsi1sk` | `JOBS`, `createdAt` | GSI `gsi1` for "most recent jobs first" |

The GSI uses a single constant partition (`JOBS`). For an assignment-sized workload that is fine. At high write rates it would become a hot partition, and the usual fix is to shard it by day (`JOBS#2026-12-16`) and query the last few days.

## The status state machine

```mermaid
stateDiagram-v2
  [*] --> PENDING: API creates job
  PENDING --> PROCESSING: worker claims
  PENDING --> FAILED: Lambda rejects (validation)
  PROCESSING --> PROCESSING: redelivery after a crash
  PROCESSING --> COMPLETED: output written
  PROCESSING --> FAILED: final attempt failed
  FAILED --> PENDING: user clicks Retry
  COMPLETED --> [*]
```

Every status change goes through `JobRepository.transition()` in `packages/shared/src/jobs.ts`. It builds an `UpdateItem` with a `ConditionExpression` of the form `#status IN (:allowedPrevious...)`. If another writer got there first, DynamoDB rejects the write and the code receives a `TransitionRejectedError`. This is how "a status cannot jump backwards" is enforced by the database rather than by hoping the code paths never race. For example, a slow duplicate delivery cannot flip a `COMPLETED` job back to `PROCESSING`, because `PROCESSING` may only be entered from `PENDING` or `PROCESSING`.

The `PROCESSING → PROCESSING` edge exists for one reason: if a worker dies mid-job, SQS redelivers the message after the visibility timeout, and the next worker must be allowed to re-claim the job. `attempts` records how many times that happened.

## Idempotency: why duplicates are harmless

SQS standard queues and EventBridge both deliver **at least once**. Every consumer is written so that handling the same event twice has the same effect as handling it once.

The ingest Lambda checks `status === PENDING` and `queuedAt` absent before doing anything, so a repeated S3 event is skipped. If two copies race, both may send a message, and that case is covered by the worker.

The worker skips jobs that are already `COMPLETED` or `FAILED`, claims with a conditional update, writes outputs to deterministic keys (`outputs/<jobId>/thumbnail.png`), so reprocessing overwrites rather than duplicates, writes `COMPLETED` last, and deletes the message only after that. A crash at any point leads either to a skip or to a clean redo.

The API's retry endpoint moves `FAILED → PENDING` conditionally, so a double-click produces one retry and one `409`.

## Retries, backoff and the dead-letter queue

The jobs queue has a visibility timeout of 5 minutes (much longer than processing a 10 MB file takes) and a redrive policy of `maxReceiveCount: 3`.

When processing fails, the worker does not wait for the full visibility timeout. It calls `ChangeMessageVisibility` to make the message visible again after an exponential backoff of 10 s and then 20 s (5 s and 10 s locally). On the third receive, if it fails again, the worker marks the job `FAILED` with `failureStage: "processing"` and sets the visibility to 0. On the next receive attempt SQS sees the receive count would exceed 3 and moves the message to the DLQ instead of delivering it. The DLQ alarm fires within about a minute.

```
receive 1  fail  -> visible again in 10 s
receive 2  fail  -> visible again in 20 s
receive 3  fail  -> job FAILED, visible again in 0 s
receive 4         -> SQS moves the message to the DLQ -> alarm
```

Two kinds of failure are treated differently on purpose. A validation failure (the file is not what it claims) is permanent, so it is never queued and the Retry button is hidden. A processing failure (corrupt body, a transient S3 error) may succeed later, so it goes through retries, and after the DLQ the user can still click Retry, which sends a fresh message to the main queue.

## Configuration switch: local versus AWS

All AWS clients are built in `packages/shared/src/aws.ts`.

| Variable | Local value | On AWS |
| --- | --- | --- |
| `AWS_ENDPOINT_URL` | `http://floci:4566` | not set |
| `AWS_PUBLIC_ENDPOINT_URL` | `http://localhost:4566` (API only) | not set |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `test` | not set: task role or Lambda role credentials |
| `BUCKET_NAME`, `TABLE_NAME`, `QUEUE_URL`, `DLQ_URL` | fixed local names | from CDK |
| `ADMIN_TOKEN` | from Compose | from Secrets Manager via `ecs.Secret` |

When `AWS_ENDPOINT_URL` is set, the S3 client also switches to path-style addressing (`http://host:4566/bucket/key`), because the emulator cannot resolve bucket-name subdomains.

`AWS_PUBLIC_ENDPOINT_URL` solves a problem specific to running in Docker: the API container reaches the emulator as `floci`, but your browser can only reach `localhost`. Presigned URLs are opened by the browser, so the API signs them for the host the browser can see.
