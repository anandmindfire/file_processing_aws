# 02 Local development

Locally, the AWS services run inside **Floci** (`floci/floci:2.7.0`) on port `4566` (with the emulated ALB HTTP listener on port `80`, mapped to `4580` on localhost). Floci emulates the data plane (S3, DynamoDB, SQS, EventBridge, Lambda, Secrets Manager, CloudWatch Logs) **and** the edge/compute/network plane (ECS, ALB/ELBv2, CloudFront with OAC, and VPC security groups via `nftables`).

You have three ways to run the apps locally:
- **`npm run local:cdk`** — deploys the actual CDK stacks (`CDKToolkit`, `FppFoundation`, `FppPlatform` with `-c local=true`) into Floci via CloudFormation (`BucketDeployment`, ECR repositories, VPC + `nftables` SGs, ALB, CloudFront OAC, ECS Fargate tasks, CloudWatch alarms, and SNS).
- **`npm run local:ecs`** — fast SDK bootstrap (`local:bootstrap --ecs`): builds `apps/web/dist` into S3, runs `api` and `worker` as Floci ECS Fargate tasks in the emulated VPC (`FLOCI_NETWORK_SECURITY_GROUP_ENFORCEMENT_ENABLED=true`), and serves everything through CloudFront → ALB (`X-Origin-Verify`) → ECS.
- **`npm run local:apps`** — fast edit loop with Docker Compose: runs `api`, `worker`, and the Vite dev server (`apps/web/src` hot reload on `:5173` proxying `/api/*` to `api:3000`).

```mermaid
flowchart LR
  subgraph host [Your machine]
    BR[Browser]
  end
  subgraph net [Docker network fpp-net + Floci VPC]
    CF[Floci CloudFront<br/>*.cloudfront.localhost:4566] -- "OAC" --> WB[(S3 fpp-local-web)]
    CF -- "/api/* + X-Origin-Verify" --> ALB[Floci ALB :80 / host :4580]
    ALB --> API[api :3000<br/>ECS task or Compose]
    API --> F[(floci :4566<br/>S3 · DynamoDB · SQS · EventBridge<br/>Lambda · Secrets Manager · Logs)]
    WK[worker<br/>ECS task or Compose] --> F
    F -- "starts container" --> LC[Lambda container<br/>ingest]
    LC --> F
  end
  BR -- "local:ecs" --> CF
  BR -- "local:apps (:5173 HMR)" --> API
  BR -- "presigned PUT/GET<br/>localhost:4566" --> F
```

## Prerequisites

You need Node.js 22 (`nvm use` reads `.nvmrc`), Docker Desktop or Docker Engine with Compose v2, and about 2 GB of free disk for images. The AWS CLI v2 is optional but handy for looking inside the emulator. On Linux with UFW enabled, containers may be unable to reach each other through the Docker bridge; Floci's docs recommend allowing inbound traffic on `docker0` if Lambda invocations time out.

## Step 1: install dependencies

```bash
npm install
```

This installs all workspaces (the shared package, the three services, the web app and the CDK app) plus the tools the scripts use.

## Step 2: start the emulator

```bash
npm run local:up
```

This starts only the `floci` service from `infra/local/docker-compose.yml`. Several settings in that file matter: the Docker socket is mounted so Floci can run Lambda and ECS task containers; `FLOCI_SERVICES_LAMBDA_DOCKER_NETWORK: fpp-net` and `FLOCI_SERVICES_ECS_DOCKER_NETWORK: fpp-net` place spawned containers on `fpp-net` alongside Floci; `FLOCI_HOSTNAME: floci` tells Floci which hostname to advertise; `FLOCI_SERVICES_CLOUDFRONT_ALLOWED_PRIVATE_ORIGIN_HOSTS` allows CloudFront's `/api/*` origin to reach Floci's in-process ALB listener; and `FLOCI_NETWORK_SECURITY_GROUP_ENFORCEMENT_ENABLED=true` enables `nftables` security group enforcement on ECS `awsvpc` tasks.

## Step 3: create the AWS resources

```bash
npm run local:bootstrap
```

`scripts/local-bootstrap.ts` uses the AWS SDK against `http://localhost:4566` to provision the resources that mirror `infra/cdk/lib/platform-stack.ts` (and writes endpoints/IDs to `.build/local-outputs.json`). It is safe to run again; existing resources are reused and the Lambda/distribution/task definitions are updated.

| Resource | Local name | What the script sets |
| --- | --- | --- |
| S3 data bucket | `fpp-local-data` | CORS for `localhost:5173` and CloudFront, EventBridge notifications on, 7-day lifecycle |
| S3 web bucket | `fpp-local-web` | Built `apps/web/dist` assets (if present) + OAC bucket policy |
| DynamoDB table | `fpp-local-jobs` | `pk` key, GSI `gsi1` |
| SQS queues | `fpp-local-jobs`, `fpp-local-jobs-dlq` | Visibility 300 s, redrive after 3 receives |
| Secrets | `fpp-local/admin-token`, `fpp-local/origin-verify` | Injected into the ECS API task (`ADMIN_TOKEN`) and shared between CloudFront and the ALB |
| Lambda | `fpp-local-ingest` | Bundled with esbuild exactly like `NodejsFunction`, Node.js 22 |
| EventBridge rule | `fpp-local-upload-created` | `aws.s3` / `Object Created` / bucket name / `uploads/` prefix |
| VPC & security groups | `fpp-local-vpc` | `10.0.0.0/16`, 2 public + 2 private subnets, `alb`/`api`/`worker`/`endpoint` SGs (`worker` has zero inbound) |
| ALB | `fpp-local-alb` | Port 80 (`localhost:4580`), default `403`, priority 10 rule checking `X-Origin-Verify` -> `fpp-local-api-tg` (`/health`) |
| CloudFront | `fpp-local-oac`, `fpp-local-spa-rewrite` | S3 web origin (OAC) + `/api/*` ALB origin with `X-Origin-Verify` |
| ECS & logs | `fpp-local-cluster`, `/ecs/fpp-local-*` | Fargate task definitions for `api` and `worker` (services started by `--ecs` / `local:ecs`) |

**Why does `local:bootstrap` still exist alongside `local:cdk`?** A plain SDK script needs no `CDKToolkit` bootstrap stack, runs in a couple of seconds, and pairs cleanly with `local:apps` (Compose + Vite HMR). When you want to test the actual CloudFormation/CDK templates locally (`BucketDeployment`, CloudWatch alarms, SNS topic, IAM roles), run `npm run local:cdk`.

## Step 4: start the apps

### Option A: Deploy the CDK stacks into Floci (`FppFoundation` + `FppPlatform`)

```bash
npm run local:cdk
```

This builds `apps/web/dist` and the `fpp-api` / `fpp-worker` images (tagged for Floci's ECR URI), bootstraps `aws://000000000000/us-east-1` in Floci, deploys `FppFoundation` and `FppPlatform` (`-c local=true`, writing `cdk-outputs.json`), and waits for CloudFront (`http://<dist-id>.cloudfront.localhost:4566`) to pass checks. *(Run `npm run local:down && npm run local:up` first if `local:ecs` is already occupying port `80` on Floci.)*

### Option B: Floci ECS + ALB + CloudFront via `local:ecs`

```bash
npm run local:ecs
```

This builds `apps/web/dist` and the `fpp-api` / `fpp-worker` images, stops any Compose app containers, runs `local:bootstrap --ecs` (uploading the web build to `fpp-local-web` and starting `fpp-local-api` and `fpp-local-worker` as Floci ECS Fargate tasks), and waits for the CloudFront dashboard URL (`http://<dist-id>.cloudfront.localhost:4566`) to pass health checks and for direct ALB access (`http://localhost:4580/api/jobs`) to return `403`.

### Option C: Docker Compose + Vite HMR (fast UI iteration)

```bash
npm run local:apps
```

This builds and runs `api`, `worker`, and `web` in Docker Compose (the same `api`/`worker` Dockerfiles used for ECS and Fargate). The web container runs the Vite dev server with `apps/web/src` mounted for hot reload. Open http://localhost:5173.

If you prefer to run a service on your host instead (faster edit loop), stop its container and run it with `tsx`, pointing at `localhost` instead of `floci`:

```bash
export AWS_ENDPOINT_URL=http://localhost:4566 AWS_REGION=us-east-1 \
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
  BUCKET_NAME=fpp-local-data TABLE_NAME=fpp-local-jobs \
  QUEUE_URL=http://localhost:4566/000000000000/fpp-local-jobs
npm run dev -w services/worker
```

## Step 5: try it

Generate test files with `npm run samples`, then drop them on the dashboard. `photo.png`, `photo.jpg` and `report.pdf` should complete within a few seconds. `not-really.pdf` should fail immediately with a validation message and no Retry button. `broken.pdf` and `broken.png` should show "Processing" with an attempt counter, then fail after three attempts with a Retry button.

The automated version of all of this is:

```bash
npm run local:smoke
```

## Looking inside the emulator

The AWS CLI works against Floci with `--endpoint-url`. Setting a few variables first saves typing:

```bash
export AWS_ENDPOINT_URL=http://localhost:4566 AWS_REGION=us-east-1 \
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test
```

With those set, the CLI v2 picks up the endpoint automatically.

```bash
# Files in the bucket
aws s3 ls s3://fpp-local-data --recursive

# The job rows
aws dynamodb scan --table-name fpp-local-jobs \
  --query 'Items[].{id:jobId.S,status:status.S,attempts:attempts.N,error:error.S}' --output table

# Queue depths (main and DLQ)
for q in fpp-local-jobs fpp-local-jobs-dlq; do
  aws sqs get-queue-attributes --queue-url http://localhost:4566/000000000000/$q \
    --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible
done

# Peek at what is in the DLQ (does not delete)
aws sqs receive-message --queue-url http://localhost:4566/000000000000/fpp-local-jobs-dlq \
  --attribute-names All --visibility-timeout 0

# Lambda logs
aws logs tail /aws/lambda/fpp-local-ingest --follow

# API and worker logs
docker compose -f infra/local/docker-compose.yml logs -f api worker

# The ops endpoint (token from Compose)
curl -s -H "Authorization: Bearer local-admin-token" http://localhost:3000/api/admin/queues
```

To follow one job through every service, use `bash scripts/trace-job.sh <jobId> --local`.

## Resetting

`npm run local:down` stops everything and deletes volumes. Floci keeps state in memory by default, so a restart is a clean slate; run `local:bootstrap` again afterwards.

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| Upload stays at "Queued" forever | The Lambda did not run. Check `aws logs tail /aws/lambda/fpp-local-ingest`. If there are no logs, confirm the bucket has EventBridge notifications (`aws s3api get-bucket-notification-configuration --bucket fpp-local-data`) and that the rule exists (`aws events list-rules`). |
| Lambda logs show `ECONNREFUSED` or `ENOTFOUND floci` | The Lambda container is not on `fpp-net`. Check `FLOCI_SERVICES_LAMBDA_DOCKER_NETWORK` in Compose and that the network is named `fpp-net`. |
| Lambda invocations time out on Linux | A host firewall drops bridge traffic. See Prerequisites. |
| Browser upload fails with a CORS error | Bucket CORS missing. Re-run `npm run local:bootstrap`. |
| Browser upload goes to `http://floci:4566/...` | `AWS_PUBLIC_ENDPOINT_URL` is not set on the API container. |
| `Missing required environment variable` on start | Compare the service's environment in Compose with its `config.ts`. |
| Worker logs `receive failed` repeatedly | Queue does not exist yet. Run the bootstrap before `local:apps`. |
| Apple Silicon: images build but differ from AWS | Compose builds native `arm64` images locally; the push script builds `linux/amd64` for Fargate. `sharp` ships binaries for both. |
| CloudFront returns `502` or `504` for `/api/*` | Ensure `FLOCI_SERVICES_CLOUDFRONT_ALLOWED_PRIVATE_ORIGIN_HOSTS` includes `127.0.0.1` and `fpp-local-api-sg` allows TCP `3000` from Docker's bridge CIDR (`172.16.0.0/12`). |

## Alternatives to Floci

**MiniStack** listens on the same port 4566, so swap the `image:` line and keep everything else. Its `POST /_ministack/reset` clears state between test runs and `GET /_ministack/sqs/messages` is a convenient way to watch retries and DLQ moves.

**AWS's own emulator** (released November 2026) is useful as a second check in CI. It listens on HTTPS at `127.0.0.1:9297` with a self-signed certificate, so set `AWS_ENDPOINT_URL=https://127.0.0.1:9297` and `NODE_EXTRA_CA_CERTS=<path to its CA>`, and use `127.0.0.1` rather than `localhost`. It does not evaluate IAM, supports one Region and keeps everything in memory. Don't rely on it for ECS, which isn't an issue here because ECS isn't emulated locally anyway.

LocalStack Community needs an auth token since March 2026, so it is not used.

Whichever emulator you use, record its version and anything that behaved differently from AWS in [compatibility.md](compatibility.md).
