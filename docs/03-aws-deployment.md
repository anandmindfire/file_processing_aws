# 03 AWS deployment

Everything on AWS is defined in `infra/cdk` and split into two stacks that deploy in order.

| Stack | Contains | Why separate |
| --- | --- | --- |
| `FppFoundation` | ECR repositories `fpp-api` and `fpp-worker`, the monthly budget alert | Images must be pushed to ECR before ECS can start tasks from them |
| `FppPlatform` | VPC, endpoints, S3, DynamoDB, SQS + DLQ, Lambda, EventBridge rule, ECS cluster and services, ALB, CloudFront, Secrets Manager, alarms | Everything that runs; takes the image tag as input |

## Before your first deployment

**Use a sandbox account.** Emulators do not enforce IAM the way AWS does, so the first real deployment is where permission mistakes show up. Do it early, in an account where mistakes are cheap.

**Set up credentials.** `aws sts get-caller-identity` must work. The CDK app reads the account and Region from `CDK_DEFAULT_ACCOUNT` and `CDK_DEFAULT_REGION`, which the CDK CLI fills in from your profile. A concrete account is required because the stack looks up the CloudFront origin-facing prefix list.

**Bootstrap CDK once per account and Region.** This creates the bucket and roles CDK uses to deploy.

```bash
cd infra/cdk && npx cdk bootstrap
```

**Have Docker running.** You build the images locally and push them.

## Deploy with the script

```bash
ALERT_EMAIL=you@example.com npm run aws:deploy
```

`scripts/deploy.sh` performs four steps. You can run them yourself if you want to see each one.

### 1. Build the React app

```bash
npm run build -w apps/web
```

The platform stack uploads `apps/web/dist` to the web bucket with a `BucketDeployment` and invalidates CloudFront. If the folder is missing, synth prints a warning and the dashboard will be empty.

### 2. Deploy the foundation stack

```bash
cd infra/cdk
npx cdk deploy FppFoundation -c alertEmail=you@example.com
```

This creates the two ECR repositories with **immutable tags** (a Git SHA always means the same image), scan on push, and a lifecycle rule that keeps the last 10 images. It also creates a cost budget (default 20 USD a month, change with `-c monthlyBudgetUsd=50`) that emails you at 50% of actual spend and at 100% of forecast spend. Do this first so you are protected from a forgotten deployment.

### 3. Build and push images tagged with the commit SHA

```bash
IMAGE_TAG=$(git rev-parse --short HEAD) bash scripts/push-images.sh
```

The script logs Docker into ECR, builds each service for `linux/amd64` (the Fargate platform the task definitions declare), and pushes `fpp-api:<sha>` and `fpp-worker:<sha>`. Because tags are immutable, a tag that already exists is skipped. Commit your changes first; the script warns if the working tree is dirty, since the tag would not match the code.

### 4. Deploy the platform stack

```bash
npx cdk deploy FppPlatform -c imageTag=<sha> -c alertEmail=you@example.com --outputs-file ../../cdk-outputs.json
```

The first deployment takes roughly 10 to 20 minutes, mostly CloudFront. CDK asks you to approve security-related changes (IAM and security groups); read them, it is a good way to learn what the stack grants. Then confirm the SNS subscription email so alarms reach you.

| Output | Use |
| --- | --- |
| `DashboardUrl` | Open this in the browser |
| `QueueUrl`, `DlqUrl` | Inspect queues |
| `JobsTableName`, `DataBucketName` | Inspect data |
| `AdminTokenSecretArn` | Fetch the token for `/api/admin/queues` |
| `LogGroups` | Used by `scripts/trace-job.sh` |
| `ClusterName` | For `aws ecs` commands |

## Deploying a code change

Commit, then run `npm run aws:deploy` again. A new SHA produces new images, and the platform deploy updates the task definitions. ECS performs a rolling deployment, and the deployment circuit breaker rolls back automatically if new tasks fail their health checks.

If only the web app changed, the same command works; the images for that SHA are pushed again under the new tag, and the `BucketDeployment` uploads the new build.

## Verifying the deployment

```bash
# 1. End-to-end: uploads, processing, downloads, validation failure, poison file
API_URL=$(node -p "require('./cdk-outputs.json').FppPlatform.DashboardUrl") npm run local:smoke

# 2. Services healthy
aws ecs describe-services --cluster fpp-cluster \
  --services $(aws ecs list-services --cluster fpp-cluster --query 'serviceArns' --output text) \
  --query 'services[].{name:serviceName,running:runningCount,desired:desiredCount}' --output table

# 3. Ops endpoint, with the token from Secrets Manager
TOKEN=$(aws secretsmanager get-secret-value \
  --secret-id $(node -p "require('./cdk-outputs.json').FppPlatform.AdminTokenSecretArn") \
  --query SecretString --output text)
curl -s -H "Authorization: Bearer $TOKEN" "$(node -p "require('./cdk-outputs.json').FppPlatform.DashboardUrl")/api/admin/queues"

# 4. The ALB refuses direct access (no CloudFront header), expect 403 or a timeout
curl -i http://<alb-dns-name>/api/jobs
```

After the smoke test's `broken.pdf` reaches the DLQ, the `fpp-dlq-not-empty` alarm should go to `ALARM` within a couple of minutes and you should receive an email. Then trace that job with `bash scripts/trace-job.sh <jobId>` (see [04 Operations](04-operations.md)).

## Cost

Rough on-demand figures for us-east-1; check the AWS pricing pages for your Region.

| Item | Approximate cost while deployed |
| --- | --- |
| 5 interface VPC endpoints × 2 AZs | about $0.10 per hour |
| Application Load Balancer | about $0.02 to $0.03 per hour |
| 2 Fargate tasks, 0.25 vCPU / 0.5 GB | about $0.025 per hour |
| CloudFront, S3, DynamoDB on demand, SQS, Lambda, Secrets Manager (2 secrets) | cents for test traffic |

That is about **$0.15 per hour, or roughly $3.50 a day**, which becomes over $100 a month if left running. Deploying with `-c singleAzEndpoints=true` puts the interface endpoints in one AZ and removes about $0.05 per hour, at the cost of AZ resilience for AWS API access. There is no NAT Gateway; if you add one, add about $0.045 per hour plus data processing.

## Destroying everything

```bash
npm run aws:destroy        # = cd infra/cdk && npx cdk destroy --all
```

Every stateful resource is set up to go away cleanly. Buckets use `autoDeleteObjects`, the ECR repositories use `emptyOnDelete`, and the table, queues, secrets and log groups use `RemovalPolicy.DESTROY`. Secrets Manager normally schedules deletion with a recovery window; CDK's destroy policy deletes them, but if you redeploy immediately and hit a "scheduled for deletion" name clash, wait or force-delete the old secret.

After destroying, check the console's Billing → Bills page the next day and confirm nothing from the project is still accruing. The `CDKToolkit` bootstrap stack remains; it costs close to nothing and is shared by all CDK apps in the account.

## Common deployment problems

| Problem | Cause and fix |
| --- | --- |
| `Need to perform AWS calls for account ...` during synth | No credentials, or `CDK_DEFAULT_ACCOUNT` empty. Configure a profile. |
| ECS tasks stop with `CannotPullContainerError` | The image tag doesn't exist in ECR, or an ECR/S3 endpoint is missing. Check `-c imageTag` matches what you pushed. |
| Tasks stop with `ResourceInitializationError: unable to retrieve secret` | The Secrets Manager endpoint or its security group rule is missing. |
| Tasks fail health checks and roll back | The API cannot start. Read the `ApiLogs` log group; a missing env var is the usual cause. |
| `/api/*` returns 403 from CloudFront | The ALB's default rule answered because the `X-Origin-Verify` header did not match. Redeploy so both sides read the same secret version. |
| Browser upload fails with CORS on AWS | The data bucket's CORS origin is the CloudFront domain. Use the `DashboardUrl`, not a custom domain, unless you add it to the CORS rule. |
| Upload stays "Queued" on AWS | Check the `IngestLogs` log group and the `IngestErrors` alarm. Confirm the bucket shows EventBridge "On" under Properties. |
