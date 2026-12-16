# 04 Operations

## Logging conventions

Every service logs one JSON object per line through `pino` (`packages/shared/src/logger.ts`). Each line has `level`, `time` (ISO 8601), `service` (`api`, `ingest-lambda` or `worker`) and `msg`. Every line that concerns a job also carries `jobId`, which is attached once with `logger.child({ jobId })` so it cannot be forgotten on individual calls. The worker additionally adds `messageId` and `receiveCount`, and the Lambda adds `eventId` and `key`.

Secrets are redacted by the logger (`adminToken`, `authorization` headers, `ADMIN_TOKEN`), and no code logs request bodies of the upload endpoint beyond name, type and size.

A typical successful job produces lines like these, across three log groups:

```json
{"level":"info","time":"2026-12-16T10:02:11.120Z","service":"api","jobId":"3f8a…","key":"uploads/3f8a…/photo.png","msg":"upload url issued"}
{"level":"info","time":"2026-12-16T10:02:12.004Z","service":"ingest-lambda","jobId":"3f8a…","msg":"upload received"}
{"level":"info","time":"2026-12-16T10:02:12.090Z","service":"ingest-lambda","jobId":"3f8a…","detectedType":"image/png","msg":"upload checked"}
{"level":"info","time":"2026-12-16T10:02:12.140Z","service":"ingest-lambda","jobId":"3f8a…","msg":"job queued"}
{"level":"info","time":"2026-12-16T10:02:12.611Z","service":"worker","jobId":"3f8a…","receiveCount":1,"msg":"processing started"}
{"level":"info","time":"2026-12-16T10:02:12.902Z","service":"worker","jobId":"3f8a…","durationMs":291,"msg":"processing completed"}
```

## Tracing one job by jobId

The `jobId` is shown in the API responses and in the DynamoDB row. On AWS:

```bash
bash scripts/trace-job.sh 3f8a2b1c-1111-4a2b-9c3d-123456789abc
```

The script runs a CloudWatch Logs Insights query over the API, worker and Lambda log groups for the last 24 hours and prints the matching lines in time order. You can run the same query in the console under CloudWatch → Logs Insights by selecting the three log groups listed in the `LogGroups` stack output:

```
fields @timestamp, service, level, msg, receiveCount, status, err.message
| filter jobId = '3f8a2b1c-1111-4a2b-9c3d-123456789abc'
| sort @timestamp asc
| limit 200
```

Locally, `bash scripts/trace-job.sh <jobId> --local` greps the Compose logs of the API and worker and filters the Lambda's log group in Floci.

### Other useful queries

Failures in the last hour, grouped by reason:

```
fields @timestamp, service, jobId, err.message
| filter level = 'error'
| stats count() by service, err.message
```

Processing duration percentiles:

```
filter service = 'worker' and msg = 'processing completed'
| stats avg(durationMs), pct(durationMs, 95), max(durationMs) by bin(5m)
```

Jobs that needed more than one attempt:

```
filter service = 'worker' and msg = 'processing started' and receiveCount > 1
| fields @timestamp, jobId, receiveCount
```

## Alarms

| Alarm | Fires when | Means |
| --- | --- | --- |
| `fpp-dlq-not-empty` | DLQ `ApproximateNumberOfMessagesVisible` maximum > 0 over 1 minute | A job failed all three attempts |
| `fpp-ingest-lambda-errors` | Lambda `Errors` sum > 0 over 1 minute | The Lambda threw: an AWS call failed or a bug. A rejected bad file does not count, by design |

Both notify the `AlarmTopic` SNS topic, which emails the `alertEmail` address once you confirm the subscription. Missing data is treated as not breaching, so a quiet system stays in `OK`.

To test the DLQ alarm on purpose, upload `samples/broken.pdf` (generate it with `npm run samples`). It passes the Lambda's header check, fails three times in the worker, and lands in the DLQ about 30 seconds later.

## Working with the dead-letter queue

A message in the DLQ is a job that failed every attempt. Its DynamoDB row is already `FAILED` with an `error`, so the dashboard shows it with a Retry button.

You have two ways to retry. The first is the dashboard's Retry button (or `POST /api/jobs/<jobId>/retry`), which moves the job to `PENDING` and sends a fresh message to the main queue. The old copy stays in the DLQ until it expires after 14 days or you purge it. This is the per-job path a user would take.

The second is to redrive the DLQ in bulk, for example after fixing a bug in the worker that failed many jobs. SQS has a built-in move task:

```bash
aws sqs start-message-move-task \
  --source-arn $(aws sqs get-queue-attributes --queue-url "$DLQ_URL" --attribute-names QueueArn --query Attributes.QueueArn --output text)
```

Redriven messages go back to the main queue, but their jobs are `FAILED`, and the worker skips `FAILED` jobs as stale. To reprocess them this way, first reset those jobs to `PENDING` (the retry endpoint does exactly that for one job). In practice, prefer the retry endpoint, and use the move task only together with a small script that calls retry for each `jobId`.

After the DLQ is drained, the alarm returns to `OK` on its own. To clear it without reprocessing, purge the queue with `aws sqs purge-queue --queue-url "$DLQ_URL"`.

## The ops endpoint

`GET /api/admin/queues` returns waiting and in-flight message counts for the main queue and the DLQ. It requires `Authorization: Bearer <ADMIN_TOKEN>`. On AWS the token lives in Secrets Manager and is injected into the API task as an environment variable by `ecs.Secret`; it never appears in Git, the image or the logs. If `ADMIN_TOKEN` isn't configured, the route answers 404. See [03 AWS deployment](03-aws-deployment.md) for the curl command.

## Day-to-day commands

```bash
# Follow live logs on AWS
aws logs tail <ApiLogs group> --follow
aws logs tail <WorkerLogs group> --follow --filter-pattern '{ $.level = "error" }'

# Scale the worker (temporary; the next cdk deploy resets it to 1)
aws ecs update-service --cluster fpp-cluster --service <WorkerService name> --desired-count 2

# Force a fresh deployment of the same image (e.g. to pick up a rotated secret)
aws ecs update-service --cluster fpp-cluster --service <ApiService name> --force-new-deployment
```

## Log retention

All three log groups keep logs for one week and are deleted by `cdk destroy`. Change `logs.RetentionDays.ONE_WEEK` in the platform stack if you need longer.
