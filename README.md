# File processing platform

Upload a PDF, PNG or JPG from a web dashboard. A background worker makes a thumbnail for images and reads page count and metadata for PDFs. The dashboard shows each job as it moves through **pending → processing → completed / failed**, lets you download the result, and lets you retry a failed job.

The same code runs against a local AWS emulator (Floci) and on real AWS. The only difference between the two is environment variables, mainly `AWS_ENDPOINT_URL`, which is set locally and absent on AWS.

```mermaid
flowchart LR
  B[Browser] -- "1 POST /api/uploads" --> CF[CloudFront]
  CF -- "/api/*" --> ALB --> API[ECS Fargate: API]
  API -- "2 job row PENDING" --> DDB[(DynamoDB)]
  API -- "3 presigned PUT URL" --> B
  B -- "4 PUT file bytes" --> S3[(S3 data bucket<br/>uploads/)]
  S3 -- "5 Object Created" --> EB[EventBridge]
  EB -- "6" --> L[Lambda: ingest]
  L -- "7 validate + send" --> Q[[SQS jobs]]
  Q -. "after 3 receives" .-> DLQ[[SQS DLQ]] --> AL((CloudWatch alarm))
  Q -- "8 long poll" --> W[ECS Fargate: worker]
  W -- "9 thumbnail / metadata" --> S3o[(S3 outputs/)]
  W -- "10 COMPLETED / FAILED" --> DDB
  B -- "11 poll GET /api/jobs" --> CF
  CF -- "default" --> WEB[(S3 web bucket)]
```

## Start here

If you are new to the project, read the docs in this order. Each one builds on the previous.

| Doc | What it explains |
| --- | --- |
| [01 Architecture](docs/01-architecture.md) | The end-to-end flow, every component's job, the data model, the status state machine, how retries, idempotency and the DLQ work |
| [02 Local development](docs/02-local-development.md) | Running everything on your machine with Floci and Docker Compose, step by step, and how to inspect the emulator |
| [03 AWS deployment](docs/03-aws-deployment.md) | Deploying with CDK to ECS Fargate, what gets created, verifying it, cost, and `cdk destroy` |
| [04 Operations](docs/04-operations.md) | Tracing one job by `jobId`, alarms, the DLQ, redriving messages |
| [05 Security and networking](docs/05-security-and-networking.md) | Subnets, security groups, VPC endpoints, IAM least privilege, secrets |
| [06 Design decisions](docs/06-design-decisions.md) | Why each choice was made, including **why there is no RDS** and how to add it if you need it |
| [07 Testing](docs/07-testing.md) | Unit tests, the end-to-end smoke test, a manual test plan, and the "done when" checklist |
| [08 Code walkthrough](docs/08-code-walkthrough.md) | File-by-file tour of the repository |
| [Compatibility log](docs/compatibility.md) | Emulator version and every place local behaviour differed from AWS (fill this in as you test) |

## Quick start: local

Prerequisites: Node.js 22, Docker with Compose, and optionally the AWS CLI for inspecting the emulator.

```bash
npm install
npm run local:up          # start Floci on localhost:4566 (ALB on :4580)
npm run local:bootstrap   # create AWS resources in Floci (data + VPC/ALB/CF/ECS)
npm run local:apps        # build + start api (3000), worker, web (5173) in Compose
# Or run the full stack inside Floci (ECS + ALB + CloudFront + VPC):
npm run local:ecs
# Or deploy the actual CDK stacks (FppFoundation + FppPlatform) into Floci:
npm run local:cdk
```

Open http://localhost:5173 and upload a file. In a second terminal, `npm run local:smoke` runs the full end-to-end check, including a broken file that must end up in the dead-letter queue. `npm run local:down` removes everything.

## Quick start: AWS

Prerequisites: an AWS account you can use as a sandbox, credentials configured (`aws sts get-caller-identity` works), Docker, and a one-time `npx cdk bootstrap` in the target account and Region.

```bash
ALERT_EMAIL=you@example.com npm run aws:deploy   # builds web, deploys, pushes images, deploys platform
API_URL=https://<DashboardUrl> npm run local:smoke
npm run aws:destroy                               # remove everything when you are done
```

Interface VPC endpoints and the ALB bill by the hour, so destroy the stacks after each session. Details and a cost table are in [03 AWS deployment](docs/03-aws-deployment.md).

## Repository layout

```
apps/web/               React + Vite dashboard
services/api/           Fastify API (ECS Fargate behind ALB)
services/worker/        SQS consumer: sharp thumbnails, pdf-lib metadata (ECS Fargate)
services/ingest-lambda/ EventBridge-triggered validator that queues jobs
packages/shared/        Config, AWS clients, logger, job repository, state machine
infra/cdk/              CDK v2: FppFoundation (ECR, budget) + FppPlatform (everything else)
infra/local/            Docker Compose for Floci + the three apps
scripts/                Local bootstrap, smoke test, image push, deploy, job tracing
docs/                   The documentation listed above
```

## Requirements map

| Requirement | Where it is met |
| --- | --- |
| Browser uploads straight to S3 with a presigned URL, API never handles bytes | `services/api/src/routes/uploads.ts` (5-minute presigned PUT, 16 KB body limit), `apps/web/src/api.ts` |
| Event-driven and asynchronous | S3 → EventBridge → Lambda → SQS → worker; `infra/cdk/lib/platform-stack.ts` |
| Retries and a DLQ | Queue redrive `maxReceiveCount: 3`, worker backoff in `services/worker/src/poller.ts` |
| Idempotent worker | Conditional status updates + deterministic output keys, `services/worker/src/processor.ts` |
| Status cannot jump backwards | `packages/shared/src/status.ts` + `ConditionExpression` in `jobs.ts` |
| Same code locally and on AWS | `packages/shared/src/aws.ts` (the `AWS_ENDPOINT_URL` switch) |
| Everything in CDK, removed by `cdk destroy` | `RemovalPolicy.DESTROY`, `autoDeleteObjects`, `emptyOnDelete` throughout `infra/cdk` |
| Alarm on DLQ > 0 and Lambda errors | `DlqNotEmpty` and `IngestErrors` alarms in the platform stack |
| Trace one job by `jobId` | Every log line carries `jobId`; `scripts/trace-job.sh` |
| Least-privilege IAM, no wildcards | Explicit actions per role; exceptions explained in [05](docs/05-security-and-networking.md) |
| Secrets via `ecs.Secret` | `ADMIN_TOKEN` injected into the API task from Secrets Manager |
| No NAT, private subnets + VPC endpoints | `natGateways: 0`, `PRIVATE_ISOLATED`, 2 gateway + 5 interface endpoints |
