# 06 Design decisions

Each section states the decision, the reason, and what would make you choose differently.

## Is RDS needed? No, and here is how to add it if it becomes needed

**Decision: DynamoDB only, no RDS.**

The application has exactly three data access patterns: create a job, read or update one job by its id, and list the most recent jobs. DynamoDB serves the first two with a key lookup and the third with one GSI query. Its conditional writes are also what enforces the status state machine, and they do so atomically without transactions or locks.

Adding RDS would bring real costs for no functional gain. A database instance must live in the VPC with its own security group and subnet group. It bills by the hour even when idle (the smallest PostgreSQL instance is roughly $12 to $15 a month, more with Multi-AZ), whereas DynamoDB on demand costs nothing when idle. It needs connection pooling as tasks scale, credential rotation, backups and engine upgrades. And if the Lambda ever needed it, the Lambda would have to move into the VPC.

**When RDS would be the right call.** Relational data that changes the design: users, teams and per-tenant quotas with foreign keys; ad-hoc reporting ("jobs per user per week, by file type"); search and filtering on many columns; or an existing team skill set and tooling built around SQL. At that point you would likely keep DynamoDB for the hot job-status path, or move it entirely, depending on how much of the workload is relational.

### How to add PostgreSQL on RDS, if you need it

The pieces below fit into the existing stack without changing the network design: the database goes in the private isolated subnets, and no new VPC endpoint is needed because tasks connect to it inside the VPC.

```ts
// infra/cdk/lib/platform-stack.ts (additions)
import * as rds from "aws-cdk-lib/aws-rds";

const dbSg = new ec2.SecurityGroup(this, "DbSg", { vpc, description: "Postgres from API and worker", allowAllOutbound: false });
dbSg.addIngressRule(apiSg, ec2.Port.tcp(5432), "API to Postgres");
dbSg.addIngressRule(workerSg, ec2.Port.tcp(5432), "Worker to Postgres");

const db = new rds.DatabaseInstance(this, "Db", {
  engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
  instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
  vpc,
  vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
  securityGroups: [dbSg],
  credentials: rds.Credentials.fromGeneratedSecret("app"), // stored in Secrets Manager
  databaseName: "fpp",
  allocatedStorage: 20,
  multiAz: false,                       // sandbox; true for production
  storageEncrypted: true,
  backupRetention: cdk.Duration.days(1),
  deletionProtection: false,
  removalPolicy: cdk.RemovalPolicy.DESTROY, // so `cdk destroy` removes it
});

// Inject connection details into the API (same for the worker container):
apiContainer.addSecret("DB_HOST", ecs.Secret.fromSecretsManager(db.secret!, "host"));
apiContainer.addSecret("DB_PORT", ecs.Secret.fromSecretsManager(db.secret!, "port"));
apiContainer.addSecret("DB_NAME", ecs.Secret.fromSecretsManager(db.secret!, "dbname"));
apiContainer.addSecret("DB_USER", ecs.Secret.fromSecretsManager(db.secret!, "username"));
apiContainer.addSecret("DB_PASSWORD", ecs.Secret.fromSecretsManager(db.secret!, "password"));
```

(To use `apiContainer`, keep the return value of `apiTask.addContainer(...)` in a variable.)

On the application side, add `pg` to the shared package, create one `Pool` per process from those variables with TLS on (`ssl: { rejectUnauthorized: true }` plus the RDS CA bundle), and implement the same `JobRepository` methods. The state machine translates directly: `UPDATE jobs SET status = $2 ... WHERE job_id = $1 AND status = ANY($3) RETURNING *`, treating zero rows updated as `TransitionRejectedError`. Run migrations from a one-off ECS task or at API startup with a lock.

Locally you have two options, and both keep "only environment variables change": a `postgres:16` service in Docker Compose with `DB_HOST=postgres`, or Floci's RDS emulation, which runs a real PostgreSQL container behind the RDS API. The Compose service is simpler and is the one to start with.

## Lambda for ingest, ECS Fargate for the API and worker

Lambda suits short, event-triggered glue: the ingest function runs for milliseconds, only when a file arrives, and costs nothing otherwise. It is a poor fit for heavy work, because of the 15-minute limit, per-invocation billing on long CPU-bound runs, and the friction of native modules like `sharp`. The worker therefore runs on Fargate, where it is a normal long-running container, and so does the API, which is a server.

You might choose differently if traffic were very spiky and processing always took seconds: an SQS-triggered Lambda worker would scale to zero. The ECS choice here favours predictable cost, no time limit, and the ability to process large files later.

## EventBridge rather than direct S3-to-Lambda notifications

Direct S3 notifications are simpler, but a bucket allows only one notification per event type and prefix combination, and changing it means editing the bucket. With EventBridge, the bucket emits every event once and any number of rules can consume it. Adding a virus scanner, an audit log or an analytics feed later is a new rule, not a change to the bucket. The trade-off is slightly higher latency and a small per-event cost.

## Lambda in front of SQS rather than EventBridge → SQS directly

EventBridge can target SQS directly, which would remove the Lambda. The Lambda earns its place by validating the real file before it reaches the worker, failing obviously bad uploads in milliseconds with a clear message, keeping garbage out of the queue (so the DLQ only holds genuinely surprising failures), and shaping the message into a small, versioned contract (`JobMessage`) rather than passing raw S3 event JSON to the worker.

## One data bucket with prefixes

`uploads/` and `outputs/` share one bucket. The EventBridge rule filters on `uploads/`, and IAM permissions are granted per prefix, so the separation is still enforced. Two buckets would be equally valid and would allow different encryption keys or replication rules per side. One bucket keeps CORS, lifecycle and the event rule in one place.

## Presigned PUT rather than presigned POST

A presigned PUT is the simplest browser upload: one request, the file as the body. Its weakness is that it can't enforce a maximum size, which is why the Lambda re-checks size. A presigned POST with a `content-length-range` policy would make S3 itself reject large files. Switch to POST if oversized uploads become a cost or abuse issue.

## Polling rather than WebSockets

The dashboard polls every 2.5 seconds while visible. For a handful of users this is trivial load, keeps the API stateless, and works through CloudFront with no extra infrastructure. Real-time push (API Gateway WebSockets, or AppSync subscriptions fed by DynamoDB Streams) is the upgrade path when many users watch at once.

## No NAT Gateway

The tasks only talk to AWS services, so VPC endpoints cover every need. A NAT Gateway costs about the same per hour as the interface endpoints, plus a per-GB charge, and opens a path to the whole internet. Endpoints are closer to a production setup and keep traffic private.

## Explicit image tags with immutable ECR repositories

`ContainerImage.fromAsset` would let CDK build and push images for you, but tags would be content hashes in CDK's shared asset repository. Tagging with the Git SHA in dedicated, immutable repositories means you can always answer "which commit is running?" by looking at the task definition, and roll back by deploying an older SHA.

## Bundling services with esbuild

The API and worker are bundled into a single file each, the same way `NodejsFunction` bundles the Lambda. Runtime images then need no `node_modules` (except `sharp`, which has native binaries and is installed separately for the image's platform). Images are smaller, start faster, and the shared package is compiled in without publishing it.

## TypeScript 5.9 rather than 7

TypeScript 7 (the native compiler) is out, but parts of the toolchain around CDK still assume the 5.x API. 5.9 is pinned for stability; type-checking is the only thing `tsc` does here, since esbuild and Vite do the actual compiling.
