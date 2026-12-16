# 08 Code walkthrough

A guided tour of the repository in the order a request travels through it. Read the files alongside this page.

## The monorepo

The root `package.json` declares npm workspaces, so one `npm install` installs everything and `@fpp/shared` resolves to `packages/shared` without publishing. Shared settings live in `tsconfig.base.json` (strict mode, `noUncheckedIndexedAccess`, `noEmit`). TypeScript only type-checks; esbuild produces every runtime artifact (API, worker, Lambda) and Vite builds the web app.

## packages/shared: the code every service depends on

`src/aws.ts` is where local versus AWS is decided. `endpointUrl()` reads `AWS_ENDPOINT_URL`; every client factory passes it through when present. `createS3Client()` turns on `forcePathStyle` only when an endpoint is set. `createPresignS3Client()` prefers `AWS_PUBLIC_ENDPOINT_URL`, because presigned URLs are opened by the browser. If you remember one file from this repository, make it this one.

`src/files.ts` holds the file rules: the three supported types, the 10 MB default limit, `sanitizeFileName`, the key layout (`uploadKey`, `outputKey`, `jobIdFromUploadKey`) and `sniffContentType`, which checks magic numbers. The API and the Lambda share these, so they cannot disagree.

`src/status.ts` defines the four statuses and, for each, which statuses may precede it. That table is the whole state machine.

`src/jobs.ts` is the DynamoDB access layer. `create()` uses `attribute_not_exists(pk)` so a UUID collision can never overwrite a job. `transition()` builds an update whose condition is "the current status is one of the allowed previous statuses", optionally sets fields, removes fields and increments `attempts`, and converts DynamoDB's `ConditionalCheckFailedException` into a domain error, `TransitionRejectedError`. `markQueued()` is the Lambda's once-only marker. `toPublicJob()` strips internal key attributes before anything is sent to the browser.

`src/messages.ts` defines `JobMessage`, the contract between the Lambda (and the retry endpoint) and the worker, and validates it on the way in.

`src/logger.ts` creates the pino logger with `service` on every line, ISO timestamps, string levels and redaction of secret fields.

`src/status.test.ts` contains the unit tests for the state machine and file rules.

## services/api: the Fastify server

`src/index.ts` loads config, builds the app, listens on `0.0.0.0` and handles `SIGTERM` so ECS deployments drain cleanly.

`src/config.ts` reads environment variables and fails fast with a clear message if a required one is missing.

`src/app.ts` builds dependencies once (`createDeps`) and passes them to route plugins, which makes routes easy to test with fakes. It sets the 16 KB body limit, registers `/health` outside `/api` (so CloudFront never exposes it, while the ALB can still reach it), mounts the routes under `/api`, and installs an error handler that never leaks stack traces.

`src/routes/uploads.ts` validates the request with a JSON schema, then checks type and size, creates the job, and returns a presigned PUT. Note that it creates the row before returning the URL, and that the response tells the browser exactly which headers to send.

`src/routes/jobs.ts` contains list, get, download (a presigned GET with a friendly file name and `attachment` disposition) and retry. Retry refuses validation failures, performs the conditional `FAILED → PENDING` transition, sends the message, and reverts to `FAILED` if sending fails, so a job is never `PENDING` without a message behind it.

`src/routes/admin.ts` compares the bearer token with `timingSafeEqual` and returns queue depths.

`Dockerfile` installs only the API's workspace dependencies, bundles to `dist/index.cjs`, and copies just that file into a slim runtime image running as the unprivileged `node` user.

## services/ingest-lambda: the validator

`src/handler.ts` creates its clients at module load so warm invocations reuse them. The handler extracts the `jobId` from the key and ignores objects that aren't job uploads. It skips the event if the job isn't `PENDING` or is already queued, validates size and magic bytes (reading only 16 bytes), marks bad files `FAILED` without throwing, and for good files sends the message first and records `queuedAt` second. Read the comments on ordering; they are the core idempotency argument for this step.

On AWS, CDK's `NodejsFunction` bundles this file. It leaves `@aws-sdk/*` out of the bundle because the Node.js 22 runtime provides SDK v3. Locally, `scripts/local-bootstrap.ts` bundles it with the same esbuild settings but includes the SDK.

## services/worker: the processor

`src/index.ts` wires dependencies and starts the poller; `SIGTERM` stops polling but lets the current batch finish within ECS's 30-second stop timeout.

`src/poller.ts` long-polls with `WaitTimeSeconds: 20` and asks for `ApproximateReceiveCount`. Each message is handled to an outcome: `ack` deletes it, `retry` sets visibility to an exponential backoff, and `dead-letter` sets visibility to 0 so SQS moves it to the DLQ on the next receive. The receive call uses an `AbortController` so shutdown doesn't wait out a long poll.

`src/processor.ts` is the idempotent heart of the system. Its header comment lists the four properties that make duplicates harmless. Notice that it decides "final attempt" from the receive count, writes `FAILED` only on the final attempt, and returns outcomes rather than calling SQS itself, which keeps it testable.

`src/processors/image.ts` uses `sharp` with `failOn: "warning"`, applies EXIF rotation, and resizes to fit inside the box without enlarging small images.

`src/processors/pdf.ts` loads with `pdf-lib`, reads page count and the document info fields, lists the first 50 page sizes, and refuses documents with no readable pages.

`Dockerfile` bundles the worker but leaves `sharp` external, then installs `sharp` alone in a clean folder so the runtime image gets the right native binary for its platform.

## apps/web: the dashboard

`src/api.ts` wraps the API. `uploadFile()` makes two calls, the presign request and then the `PUT` to S3, using `XMLHttpRequest` for the second so the UI can show upload progress.

`src/useJobs.ts` polls every 2.5 seconds and pauses while the tab is hidden.

`src/components/UploadPanel.tsx` handles drag-and-drop and the file picker, filters types client-side, and shows per-file progress or errors.

`src/components/StatusTrack.tsx` draws the three-stage track (Queued, Processing, Done). A failed job stops at the stage where it failed, and colour shows the outcome.

`src/components/JobRow.tsx` shows a job's file, track, result or error, and the Download and Retry actions, hiding Retry for validation failures.

`vite.config.ts` proxies `/api` locally. The app only ever calls relative `/api/...` URLs, which is what lets the same build work behind CloudFront.

## infra/cdk: the infrastructure

`bin/app.ts` reads context (`prefix`, `alertEmail`, `imageTag`, `monthlyBudgetUsd`, `singleAzEndpoints`) and creates the two stacks with an explicit dependency.

`lib/foundation-stack.ts` contains the ECR repositories and the budget.

`lib/platform-stack.ts` is organised in sections that match the architecture: network, storage, queues, secrets, Lambda and EventBridge, ECS, ALB, CloudFront, alarms and outputs. Things worth studying: the security group rules near the top (they are the whole network policy); the IAM statements next to each workload (each names an action and a prefix); the listener's default 403 plus the header rule; the CloudFront Function that rewrites app routes to `index.html` only on the S3 behaviour, so API 404s stay JSON; and the CORS rule added after the distribution exists, because it needs the distribution's domain.

## infra/local and scripts

`infra/local/docker-compose.yml` runs Floci and the three apps on the `fpp-net` network. The `x-aws-local` block holds the environment shared by API and worker; compare it with the `environment` blocks in the platform stack to see that the variable names are identical.

`scripts/local-bootstrap.ts` provisions the emulator. `scripts/samples.ts` and `make-samples.ts` generate test files. `scripts/smoke-test.ts` is the end-to-end test. `scripts/push-images.sh`, `deploy.sh` and `trace-job.sh` are the AWS helpers described in docs 03 and 04.
