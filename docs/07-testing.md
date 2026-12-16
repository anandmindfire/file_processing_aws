# 07 Testing

Testing happens at three levels: fast unit tests with no AWS at all, an automated end-to-end smoke test that runs against either the emulator or AWS, and a short manual test plan for the parts only a person can judge (the dashboard, the alarm email).

## Unit tests

```bash
npm test
```

These use Node's built-in test runner and need nothing running. They cover the state machine (a `COMPLETED` job can never move backwards, retry is only allowed from `FAILED`, redelivery may re-claim `PROCESSING`), the file rules (upload keys round-trip the `jobId`, file names are sanitised, magic bytes are detected), and the real processors (a thumbnail fits the box and keeps aspect ratio, a truncated PNG is rejected, a PDF's page count and title are read, a broken PDF is rejected).

`npm run typecheck` type-checks every workspace, and `npx cdk synth` (with credentials) validates the infrastructure.

## End-to-end smoke test

```bash
npm run local:smoke                                   # auto-detects Compose (:3000) or Floci CloudFront
API_URL=https://<DashboardUrl> npm run local:smoke    # against AWS
```

`scripts/smoke-test.ts` generates its own files and drives the system only through the public API and presigned URLs, exactly like the browser does. When running against Floci CloudFront (`npm run local:ecs`), it also verifies that CloudFront serves the built dashboard via OAC and that direct ALB access without `X-Origin-Verify` returns `403`.

| Case | Expectation |
| --- | --- |
| `photo.png`, `photo.jpg`, `report.pdf` | Reach `COMPLETED`; the download URL returns a non-empty file |
| `not-really.pdf` (text with a `.pdf` name) | Reaches `FAILED` with `failureStage: "validation"` |
| `broken.pdf` (valid header, corrupt body) | Reaches `FAILED` after exactly 3 attempts; locally, the DLQ holds a message |

It prints one `PASS`/`FAIL` line per check and exits non-zero on any failure, so it can gate CI.

## Manual test plan

Run these once locally and once on AWS. Write down anything that differs in [compatibility.md](compatibility.md).

| What to do | What you should see |
| --- | --- |
| Upload a large phone photo (JPEG) | Thumbnail is upright (EXIF rotation applied) and at most 256 px on its long side |
| Upload a multi-page PDF | Page count and title (if set) shown; metadata JSON downloads |
| Upload two files at once | Both appear and progress independently |
| Upload `broken.png` | Shows "attempt 2", "attempt 3", then Failed with a Retry button |
| Click Retry on that job | Goes back to Queued, fails again three times (the file is still broken) |
| Call `POST /api/jobs/<id>/retry` twice in a row with curl | First returns 202, second returns 409 "Only failed jobs can be retried." (in the UI the button disappears after one click) |
| Upload `not-really.pdf` | Fails at Queued with a clear message and no Retry button |
| Try to upload a `.gif` or a 20 MB file | Rejected before upload, with a message |
| Stop the worker (`docker compose stop worker`), upload, start it | Job waits in Queued, then completes after the worker returns |
| Kill the worker mid-job | After the visibility timeout the job is picked up again, `attempts` goes up, it completes |
| On AWS: wait 6 minutes after requesting an upload URL, then use it | S3 rejects the expired URL (emulators often skip signature checks, so test this on AWS) |
| On AWS: `curl http://<alb-dns>/api/jobs` | 403 or no response: the ALB only answers CloudFront |
| On AWS: upload `broken.pdf` | `fpp-dlq-not-empty` goes to ALARM and emails you |
| On AWS: `bash scripts/trace-job.sh <that jobId>` | Lines from api, ingest-lambda and worker, in order |
| On AWS: `npm run aws:destroy` | Both stacks delete without manual cleanup |

## "Done when" checklist

| Criterion from the assignment | How to prove it |
| --- | --- |
| Upload, processing and download work locally | `npm run local:smoke` passes the happy-path checks |
| Upload, processing and download work on AWS | Smoke test with `API_URL` set passes |
| A broken file ends up in the DLQ | Smoke test's DLQ check locally; on AWS, `aws sqs get-queue-attributes` on `DlqUrl` shows a message |
| ...and triggers an alarm | `fpp-dlq-not-empty` in ALARM, email received |
| One job can be traced by `jobId` in CloudWatch | `scripts/trace-job.sh <jobId>` output, or the Logs Insights query in [04](04-operations.md) |
| All resources defined in CDK and removed with `cdk destroy` | `cdk destroy --all` completes; no project resources remain in the console |

## Continuous integration

`.github/workflows/ci.yml` runs type-checking, unit tests and the web build on every push, and a second job that starts Floci in the runner, bootstraps it, starts the apps with Compose and runs the smoke test. Running the smoke test against AWS's own emulator as a second check is a good addition once you have its CA certificate path set up (see [02](02-local-development.md#alternatives-to-floci)); keep in mind it does not evaluate IAM.
