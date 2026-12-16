/**
 * Creates the AWS resources the app needs inside Floci (`floci/floci:2.7.0+`).
 * Mirrors infra/cdk/lib/platform-stack.ts:
 *   - Data plane: S3 (data + web buckets), DynamoDB, SQS + DLQ, Secrets Manager,
 *     IAM role, Ingest Lambda, EventBridge rule, CloudWatch log groups.
 *   - Network & edge: VPC, public/private subnets, security groups, ALB
 *     (default 403 + X-Origin-Verify rule), CloudFront (OAC, SpaRewrite
 *     function, S3 web origin + ALB /api/* custom origin).
 *   - Compute: ECS cluster and task definitions (with `--ecs`, also starts
 *     the Fargate services in Floci instead of running them in Docker Compose).
 *
 * By default `npm run local:apps` still runs api/worker/web in Docker Compose
 * for fast Vite HMR; use `npm run local:ecs` (or `--ecs`) to run api/worker on
 * Floci ECS behind the emulated ALB and CloudFront distribution. Safe to run
 * repeatedly.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { build } from "esbuild";
import AdmZip from "adm-zip";
import {
  S3Client, CreateBucketCommand, PutBucketCorsCommand, PutBucketNotificationConfigurationCommand,
  PutBucketLifecycleConfigurationCommand, PutBucketPolicyCommand, PutObjectCommand, ListBucketsCommand,
} from "@aws-sdk/client-s3";
import { DynamoDBClient, CreateTableCommand, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { SQSClient, CreateQueueCommand, GetQueueAttributesCommand, SetQueueAttributesCommand } from "@aws-sdk/client-sqs";
import { SecretsManagerClient, CreateSecretCommand, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { IAMClient, CreateRoleCommand, GetRoleCommand } from "@aws-sdk/client-iam";
import {
  LambdaClient, CreateFunctionCommand, UpdateFunctionCodeCommand, UpdateFunctionConfigurationCommand,
  GetFunctionCommand, AddPermissionCommand, waitUntilFunctionActiveV2, waitUntilFunctionUpdatedV2,
} from "@aws-sdk/client-lambda";
import { EventBridgeClient, PutRuleCommand, PutTargetsCommand } from "@aws-sdk/client-eventbridge";
import {
  EC2Client, CreateVpcCommand, DescribeVpcsCommand, CreateSubnetCommand, DescribeSubnetsCommand,
  CreateSecurityGroupCommand, DescribeSecurityGroupsCommand, AuthorizeSecurityGroupIngressCommand,
} from "@aws-sdk/client-ec2";
import {
  ElasticLoadBalancingV2Client, CreateLoadBalancerCommand, DescribeLoadBalancersCommand,
  CreateTargetGroupCommand, DescribeTargetGroupsCommand, CreateListenerCommand, DescribeListenersCommand,
  CreateRuleCommand, DescribeRulesCommand, ModifyRuleCommand,
} from "@aws-sdk/client-elastic-load-balancing-v2";
import {
  CloudFrontClient, CreateOriginAccessControlCommand, ListOriginAccessControlsCommand,
  CreateFunctionCommand as CfCreateFunctionCommand, UpdateFunctionCommand as CfUpdateFunctionCommand,
  DescribeFunctionCommand as CfDescribeFunctionCommand, PublishFunctionCommand as CfPublishFunctionCommand,
  CreateDistributionCommand, ListDistributionsCommand, GetDistributionConfigCommand, UpdateDistributionCommand,
} from "@aws-sdk/client-cloudfront";
import { CloudWatchLogsClient, CreateLogGroupCommand } from "@aws-sdk/client-cloudwatch-logs";
import {
  ECSClient, CreateClusterCommand, RegisterTaskDefinitionCommand,
  CreateServiceCommand, DescribeServicesCommand, UpdateServiceCommand,
} from "@aws-sdk/client-ecs";
import { LOCAL, clientConfig } from "./local-config.js";

const s3 = new S3Client({ ...clientConfig, forcePathStyle: true });
const ddb = new DynamoDBClient(clientConfig);
const sqs = new SQSClient(clientConfig);
const secrets = new SecretsManagerClient(clientConfig);
const iam = new IAMClient(clientConfig);
const lambda = new LambdaClient(clientConfig);
const eventbridge = new EventBridgeClient(clientConfig);
const ec2 = new EC2Client(clientConfig);
const elbv2 = new ElasticLoadBalancingV2Client(clientConfig);
const cloudfront = new CloudFrontClient(clientConfig);
const cwLogs = new CloudWatchLogsClient(clientConfig);
const ecs = new ECSClient(clientConfig);

const ROOT = path.join(import.meta.dirname, "..");
const step = (msg: string) => console.log(`\n▸ ${msg}`);
const ok = (msg: string) => console.log(`  ✓ ${msg}`);

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".map": "application/json",
};

async function ignore<T>(promise: Promise<T>, ...names: string[]): Promise<T | undefined> {
  try {
    return await promise;
  } catch (err) {
    if (err instanceof Error && names.includes(err.name)) return undefined;
    throw err;
  }
}

async function waitForEmulator() {
  step(`Waiting for the emulator at ${LOCAL.hostEndpoint}`);
  for (let i = 0; i < 30; i++) {
    try {
      await s3.send(new ListBucketsCommand({}));
      ok("emulator is up");
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error("Emulator not reachable. Did you run `npm run local:up`?");
}

async function dataBucket() {
  step(`S3 data bucket ${LOCAL.bucket}`);
  await ignore(s3.send(new CreateBucketCommand({ Bucket: LOCAL.bucket })), "BucketAlreadyOwnedByYou", "BucketAlreadyExists");
  // Same switch as `eventBridgeEnabled: true` in CDK.
  await s3.send(new PutBucketNotificationConfigurationCommand({
    Bucket: LOCAL.bucket,
    NotificationConfiguration: { EventBridgeConfiguration: {} },
  }));
  await ignore(s3.send(new PutBucketLifecycleConfigurationCommand({
    Bucket: LOCAL.bucket,
    LifecycleConfiguration: {
      Rules: [
        { ID: "expire-uploads", Status: "Enabled", Filter: { Prefix: "uploads/" }, Expiration: { Days: 7 } },
        { ID: "expire-outputs", Status: "Enabled", Filter: { Prefix: "outputs/" }, Expiration: { Days: 7 } },
      ],
    },
  })), "NotImplemented");
  ok("bucket, EventBridge notifications, lifecycle");
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

async function webBucket() {
  step(`S3 web bucket ${LOCAL.webBucket}`);
  await ignore(s3.send(new CreateBucketCommand({ Bucket: LOCAL.webBucket })), "BucketAlreadyOwnedByYou", "BucketAlreadyExists");
  const webDist = path.join(ROOT, "apps/web/dist");
  if (fs.existsSync(path.join(webDist, "index.html"))) {
    const files = walkFiles(webDist);
    for (const file of files) {
      const key = path.relative(webDist, file).split(path.sep).join("/");
      const ext = path.extname(file).toLowerCase();
      await s3.send(new PutObjectCommand({
        Bucket: LOCAL.webBucket,
        Key: key,
        Body: fs.readFileSync(file),
        ContentType: CONTENT_TYPES[ext] ?? "application/octet-stream",
      }));
    }
    ok(`uploaded ${files.length} asset(s) from apps/web/dist`);
  } else {
    ok("bucket ready (apps/web/dist not built yet; run `npm run build -w apps/web` or `npm run local:ecs`)");
  }
}

async function table() {
  step(`DynamoDB table ${LOCAL.table}`);
  await ignore(ddb.send(new CreateTableCommand({
    TableName: LOCAL.table,
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [
      { AttributeName: "pk", AttributeType: "S" },
      { AttributeName: "gsi1pk", AttributeType: "S" },
      { AttributeName: "gsi1sk", AttributeType: "S" },
    ],
    KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
    GlobalSecondaryIndexes: [{
      IndexName: "gsi1",
      KeySchema: [{ AttributeName: "gsi1pk", KeyType: "HASH" }, { AttributeName: "gsi1sk", KeyType: "RANGE" }],
      Projection: { ProjectionType: "ALL" },
    }],
  })), "ResourceInUseException");
  await waitUntilTableExists({ client: ddb, maxWaitTime: 30 }, { TableName: LOCAL.table });
  ok("table with GSI gsi1");
}

async function queues() {
  step(`SQS queues ${LOCAL.queue} + ${LOCAL.dlq}`);
  const dlq = await sqs.send(new CreateQueueCommand({ QueueName: LOCAL.dlq, Attributes: { MessageRetentionPeriod: "1209600" } }));
  const dlqArn = (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ["QueueArn"] }))).Attributes!.QueueArn!;
  const attributes = {
    VisibilityTimeout: "300",
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: String(LOCAL.maxReceives) }),
  };
  const main = await sqs.send(new CreateQueueCommand({ QueueName: LOCAL.queue }));
  await sqs.send(new SetQueueAttributesCommand({ QueueUrl: main.QueueUrl, Attributes: attributes }));
  ok(`main queue redrives to DLQ after ${LOCAL.maxReceives} receives`);
  return { queueArn: dlqArn };
}

async function ensureSecret(name: string, initialValue: string): Promise<{ arn: string; value: string }> {
  const existing = await ignore(secrets.send(new GetSecretValueCommand({ SecretId: name })), "ResourceNotFoundException");
  if (existing?.ARN && existing.SecretString !== undefined) {
    return { arn: existing.ARN, value: existing.SecretString };
  }
  const created = await secrets.send(new CreateSecretCommand({ Name: name, SecretString: initialValue }));
  return { arn: created.ARN!, value: initialValue };
}

async function secretSetup() {
  step("Secrets Manager (ADMIN_TOKEN + X-Origin-Verify)");
  const admin = await ensureSecret(LOCAL.adminSecret, "local-admin-token");
  const originVerify = await ensureSecret(LOCAL.originVerifySecret, crypto.randomBytes(16).toString("hex"));
  ok(`${LOCAL.adminSecret}, ${LOCAL.originVerifySecret}`);
  return { admin, originVerify };
}

async function role(): Promise<string> {
  const RoleName = "fpp-local-ingest-role";
  const existing = await ignore(iam.send(new GetRoleCommand({ RoleName })), "NoSuchEntityException", "NoSuchEntity");
  if (existing?.Role?.Arn) return existing.Role.Arn;
  const created = await iam.send(new CreateRoleCommand({
    RoleName,
    AssumeRolePolicyDocument: JSON.stringify({
      Version: "2012-10-17",
      Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
    }),
  }));
  return created.Role!.Arn!;
}

async function ingestFunction(): Promise<string> {
  step(`Lambda ${LOCAL.functionName}`);
  const outDir = path.join(ROOT, ".build/ingest");
  fs.mkdirSync(outDir, { recursive: true });
  // Same bundling as CDK's NodejsFunction: one esbuild bundle, CJS, Node 22.
  await build({
    entryPoints: [path.join(ROOT, "services/ingest-lambda/src/handler.ts")],
    bundle: true, platform: "node", target: "node22", format: "cjs", sourcemap: true,
    outfile: path.join(outDir, "index.js"), logLevel: "warning",
  });
  const zip = new AdmZip();
  zip.addLocalFolder(outDir);
  const ZipFile = zip.toBuffer();

  const Environment = {
    Variables: {
      TABLE_NAME: LOCAL.table,
      // The Lambda runs in its own container on fpp-net, so it uses the
      // container hostname. Floci injects AWS_ENDPOINT_URL itself.
      QUEUE_URL: `${LOCAL.containerEndpoint}/${LOCAL.account}/${LOCAL.queue}`,
      MAX_UPLOAD_BYTES: String(10 * 1024 * 1024),
      LOG_LEVEL: "debug",
    },
  };
  const exists = await ignore(lambda.send(new GetFunctionCommand({ FunctionName: LOCAL.functionName })), "ResourceNotFoundException");
  if (exists) {
    await lambda.send(new UpdateFunctionCodeCommand({ FunctionName: LOCAL.functionName, ZipFile }));
    await waitUntilFunctionUpdatedV2({ client: lambda, maxWaitTime: 60 }, { FunctionName: LOCAL.functionName });
    await lambda.send(new UpdateFunctionConfigurationCommand({ FunctionName: LOCAL.functionName, Environment }));
    ok("code and configuration updated");
  } else {
    await lambda.send(new CreateFunctionCommand({
      FunctionName: LOCAL.functionName,
      Runtime: "nodejs22.x",
      Handler: "index.handler",
      Role: await role(),
      Code: { ZipFile },
      Timeout: 30,
      MemorySize: 256,
      Environment,
    }));
    ok("created");
  }
  await waitUntilFunctionActiveV2({ client: lambda, maxWaitTime: 120 }, { FunctionName: LOCAL.functionName });
  const fn = await lambda.send(new GetFunctionCommand({ FunctionName: LOCAL.functionName }));
  return fn.Configuration!.FunctionArn!;
}

async function rule(functionArn: string) {
  step(`EventBridge rule ${LOCAL.ruleName}`);
  const { RuleArn } = await eventbridge.send(new PutRuleCommand({
    Name: LOCAL.ruleName,
    EventPattern: JSON.stringify({
      source: ["aws.s3"],
      "detail-type": ["Object Created"],
      detail: { bucket: { name: [LOCAL.bucket] }, object: { key: [{ prefix: "uploads/" }] } },
    }),
    State: "ENABLED",
  }));
  await eventbridge.send(new PutTargetsCommand({
    Rule: LOCAL.ruleName,
    Targets: [{ Id: "ingest", Arn: functionArn, RetryPolicy: { MaximumRetryAttempts: 2 } }],
  }));
  await ignore(lambda.send(new AddPermissionCommand({
    FunctionName: LOCAL.functionName,
    StatementId: "eventbridge-invoke",
    Action: "lambda:InvokeFunction",
    Principal: "events.amazonaws.com",
    SourceArn: RuleArn,
  })), "ResourceConflictException");
  ok("S3 Object Created (uploads/) -> Lambda");
}

async function ensureSubnet(vpcId: string, name: string, cidr: string, az: string): Promise<string> {
  const existing = await ec2.send(new DescribeSubnetsCommand({
    Filters: [{ Name: "vpc-id", Values: [vpcId] }, { Name: "tag:Name", Values: [name] }],
  }));
  if (existing.Subnets?.[0]?.SubnetId) return existing.Subnets[0].SubnetId;
  const created = await ec2.send(new CreateSubnetCommand({
    VpcId: vpcId,
    CidrBlock: cidr,
    AvailabilityZone: az,
    TagSpecifications: [{ ResourceType: "subnet", Tags: [{ Key: "Name", Value: name }] }],
  }));
  return created.Subnet!.SubnetId!;
}

async function ensureSecurityGroup(vpcId: string, groupName: string, description: string): Promise<string> {
  const existing = await ec2.send(new DescribeSecurityGroupsCommand({
    Filters: [{ Name: "vpc-id", Values: [vpcId] }, { Name: "group-name", Values: [groupName] }],
  }));
  if (existing.SecurityGroups?.[0]?.GroupId) return existing.SecurityGroups[0].GroupId;
  const created = await ec2.send(new CreateSecurityGroupCommand({ GroupName: groupName, Description: description, VpcId: vpcId }));
  return created.GroupId!;
}

async function network() {
  step(`VPC + subnets + security groups (${LOCAL.vpcName})`);
  const existingVpc = await ec2.send(new DescribeVpcsCommand({
    Filters: [{ Name: "tag:Name", Values: [LOCAL.vpcName] }],
  }));
  const vpcId = existingVpc.Vpcs?.[0]?.VpcId ?? (await ec2.send(new CreateVpcCommand({
    CidrBlock: "10.0.0.0/16",
    TagSpecifications: [{ ResourceType: "vpc", Tags: [{ Key: "Name", Value: LOCAL.vpcName }] }],
  }))).Vpc!.VpcId!;

  const pub1 = await ensureSubnet(vpcId, "fpp-local-public-1", "10.0.1.0/24", `${LOCAL.region}a`);
  const pub2 = await ensureSubnet(vpcId, "fpp-local-public-2", "10.0.2.0/24", `${LOCAL.region}b`);
  const priv1 = await ensureSubnet(vpcId, "fpp-local-private-1", "10.0.10.0/24", `${LOCAL.region}a`);
  const priv2 = await ensureSubnet(vpcId, "fpp-local-private-2", "10.0.11.0/24", `${LOCAL.region}b`);

  const albSgId = await ensureSecurityGroup(vpcId, "fpp-local-alb-sg", "ALB: HTTP from CloudFront");
  const apiSgId = await ensureSecurityGroup(vpcId, "fpp-local-api-sg", "API tasks: port 3000 from ALB");
  const workerSgId = await ensureSecurityGroup(vpcId, "fpp-local-worker-sg", "Worker tasks: no inbound");
  const endpointSgId = await ensureSecurityGroup(vpcId, "fpp-local-endpoint-sg", "Interface endpoints: 443 from tasks");

  await ignore(ec2.send(new AuthorizeSecurityGroupIngressCommand({
    GroupId: albSgId,
    IpPermissions: [{ IpProtocol: "tcp", FromPort: 80, ToPort: 80, IpRanges: [{ CidrIp: "0.0.0.0/0" }] }],
  })), "InvalidPermission.Duplicate");
  // Allow both the ALB SG reference (AWS parity) and Docker's RFC-1918 bridge range
  // (where Floci's in-process ELBv2 proxy originates requests under nftables SG enforcement).
  await ignore(ec2.send(new AuthorizeSecurityGroupIngressCommand({
    GroupId: apiSgId,
    IpPermissions: [{
      IpProtocol: "tcp", FromPort: 3000, ToPort: 3000,
      UserIdGroupPairs: [{ GroupId: albSgId }],
      IpRanges: [{ CidrIp: "172.16.0.0/12" }],
    }],
  })), "InvalidPermission.Duplicate");
  await ignore(ec2.send(new AuthorizeSecurityGroupIngressCommand({
    GroupId: endpointSgId,
    IpPermissions: [{
      IpProtocol: "tcp", FromPort: 443, ToPort: 443,
      UserIdGroupPairs: [{ GroupId: apiSgId }, { GroupId: workerSgId }],
    }],
  })), "InvalidPermission.Duplicate");

  ok(`vpc ${vpcId}, 4 subnets, 4 security groups (worker has zero inbound)`);
  return { vpcId, publicSubnets: [pub1, pub2], privateSubnets: [priv1, priv2], albSgId, apiSgId, workerSgId };
}

async function loadBalancer(
  net: Awaited<ReturnType<typeof network>>,
  originVerifyValue: string,
) {
  step(`ALB ${LOCAL.albName} + target group + X-Origin-Verify rule`);
  const existingLb = await ignore(elbv2.send(new DescribeLoadBalancersCommand({ Names: [LOCAL.albName] })), "LoadBalancerNotFoundException");
  const lb = existingLb?.LoadBalancers?.[0] ?? (await elbv2.send(new CreateLoadBalancerCommand({
    Name: LOCAL.albName,
    Subnets: net.publicSubnets,
    SecurityGroups: [net.albSgId],
    Type: "application",
    Scheme: "internet-facing",
  }))).LoadBalancers![0]!;

  const existingTg = await ignore(elbv2.send(new DescribeTargetGroupsCommand({ Names: [LOCAL.targetGroupName] })), "TargetGroupNotFoundException");
  const tg = existingTg?.TargetGroups?.[0] ?? (await elbv2.send(new CreateTargetGroupCommand({
    Name: LOCAL.targetGroupName,
    Protocol: "HTTP",
    Port: 3000,
    VpcId: net.vpcId,
    TargetType: "ip",
    HealthCheckPath: "/health",
    HealthCheckIntervalSeconds: 15,
    HealthyThresholdCount: 2,
  }))).TargetGroups![0]!;

  const listeners = await elbv2.send(new DescribeListenersCommand({ LoadBalancerArn: lb.LoadBalancerArn! }));
  const listener = listeners.Listeners?.[0] ?? (await elbv2.send(new CreateListenerCommand({
    LoadBalancerArn: lb.LoadBalancerArn!,
    Protocol: "HTTP",
    Port: 80,
    DefaultActions: [{
      Type: "fixed-response",
      FixedResponseConfig: { StatusCode: "403", ContentType: "text/plain", MessageBody: "Forbidden" },
    }],
  }))).Listeners![0]!;

  const rules = await elbv2.send(new DescribeRulesCommand({ ListenerArn: listener.ListenerArn! }));
  const verifyRule = rules.Rules?.find((r) => !r.IsDefault && r.Priority === "10");
  const conditions = [{ Field: "http-header", HttpHeaderConfig: { HttpHeaderName: "X-Origin-Verify", Values: [originVerifyValue] } }];
  const actions = [{ Type: "forward" as const, TargetGroupArn: tg.TargetGroupArn! }];
  if (verifyRule?.RuleArn) {
    await elbv2.send(new ModifyRuleCommand({ RuleArn: verifyRule.RuleArn, Conditions: conditions, Actions: actions }));
  } else {
    await elbv2.send(new CreateRuleCommand({ ListenerArn: listener.ListenerArn!, Priority: 10, Conditions: conditions, Actions: actions }));
  }

  ok(`ALB ${lb.DNSName} (default 403, X-Origin-Verify -> ${LOCAL.targetGroupName})`);
  return { albArn: lb.LoadBalancerArn!, albDnsName: lb.DNSName!, targetGroupArn: tg.TargetGroupArn! };
}

async function ensureSpaFunction(): Promise<string> {
  const code = Buffer.from(
    "function handler(event){var r=event.request;if(r.uri.indexOf('.')===-1){r.uri='/index.html';}return r;}",
  );
  const existing = await ignore(
    cloudfront.send(new CfDescribeFunctionCommand({ Name: LOCAL.spaFunctionName, Stage: "DEVELOPMENT" })),
    "NoSuchFunctionExists",
  );
  let etag: string;
  if (existing?.ETag) {
    const updated = await cloudfront.send(new CfUpdateFunctionCommand({
      Name: LOCAL.spaFunctionName,
      IfMatch: existing.ETag,
      FunctionConfig: { Comment: "SPA rewrite", Runtime: "cloudfront-js-2.0" },
      FunctionCode: code,
    }));
    etag = updated.ETag!;
  } else {
    const created = await cloudfront.send(new CfCreateFunctionCommand({
      Name: LOCAL.spaFunctionName,
      FunctionConfig: { Comment: "SPA rewrite", Runtime: "cloudfront-js-2.0" },
      FunctionCode: code,
    }));
    etag = created.ETag!;
  }
  const published = await cloudfront.send(new CfPublishFunctionCommand({ Name: LOCAL.spaFunctionName, IfMatch: etag }));
  return published.FunctionSummary!.FunctionMetadata!.FunctionARN!;
}

async function distributionSetup(originVerifyValue: string) {
  step("CloudFront distribution (OAC + SpaRewrite + /api/* -> ALB)");
  const oacs = await cloudfront.send(new ListOriginAccessControlsCommand({}));
  const existingOac = oacs.OriginAccessControlList?.Items?.find((i) => i.Name === LOCAL.oacName);
  const oacId = existingOac?.Id ?? (await cloudfront.send(new CreateOriginAccessControlCommand({
    OriginAccessControlConfig: {
      Name: LOCAL.oacName,
      OriginAccessControlOriginType: "s3",
      SigningBehavior: "always",
      SigningProtocol: "sigv4",
    },
  }))).OriginAccessControl!.Id!;

  const spaFnArn = await ensureSpaFunction();

  const originsConfig = {
    Quantity: 2,
    Items: [
      {
        Id: "web-s3",
        DomainName: `${LOCAL.webBucket}.s3.${LOCAL.region}.amazonaws.com`,
        OriginAccessControlId: oacId,
        S3OriginConfig: { OriginAccessIdentity: "" },
      },
      {
        Id: "alb-api",
        // Floci's ELBv2 listener runs inside the Floci container on port 80;
        // allowed via FLOCI_SERVICES_CLOUDFRONT_ALLOWED_PRIVATE_ORIGIN_HOSTS.
        DomainName: "127.0.0.1",
        CustomOriginConfig: { HTTPPort: 80, HTTPSPort: 443, OriginProtocolPolicy: "http-only" as const },
        CustomHeaders: {
          Quantity: 1,
          Items: [{ HeaderName: "X-Origin-Verify", HeaderValue: originVerifyValue }],
        },
      },
    ],
  };

  const defaultBehavior = {
    TargetOriginId: "web-s3",
    ViewerProtocolPolicy: "allow-all" as const,
    AllowedMethods: { Quantity: 2, Items: ["GET" as const, "HEAD" as const] },
    ForwardedValues: { QueryString: false, Cookies: { Forward: "none" as const } },
    MinTTL: 0,
    FunctionAssociations: {
      Quantity: 1,
      Items: [{ EventType: "viewer-request" as const, FunctionARN: spaFnArn }],
    },
  };

  const apiBehavior = {
    PathPattern: "/api/*",
    TargetOriginId: "alb-api",
    ViewerProtocolPolicy: "allow-all" as const,
    AllowedMethods: {
      Quantity: 7,
      Items: ["GET" as const, "HEAD" as const, "OPTIONS" as const, "PUT" as const, "POST" as const, "PATCH" as const, "DELETE" as const],
      CachedMethods: { Quantity: 2, Items: ["GET" as const, "HEAD" as const] },
    },
    ForwardedValues: {
      QueryString: true,
      Headers: { Quantity: 1, Items: ["*"] },
      Cookies: { Forward: "all" as const },
    },
    MinTTL: 0,
  };

  const existingList = await cloudfront.send(new ListDistributionsCommand({}));
  const existingSummary = existingList.DistributionList?.Items?.find((d) => d.Comment === LOCAL.distributionComment);
  let distId: string;
  let distDomainName: string;

  if (existingSummary?.Id) {
    distId = existingSummary.Id;
    distDomainName = existingSummary.DomainName!;
    const current = await cloudfront.send(new GetDistributionConfigCommand({ Id: distId }));
    const cfg = current.DistributionConfig!;
    cfg.Enabled = true;
    cfg.DefaultRootObject = "index.html";
    cfg.Origins = originsConfig;
    cfg.DefaultCacheBehavior = defaultBehavior;
    cfg.CacheBehaviors = { Quantity: 1, Items: [apiBehavior] };
    await cloudfront.send(new UpdateDistributionCommand({ Id: distId, IfMatch: current.ETag!, DistributionConfig: cfg }));
  } else {
    const created = await cloudfront.send(new CreateDistributionCommand({
      DistributionConfig: {
        CallerReference: `${LOCAL.distributionComment}-${Date.now()}`,
        Comment: LOCAL.distributionComment,
        Enabled: true,
        DefaultRootObject: "index.html",
        Origins: originsConfig,
        DefaultCacheBehavior: defaultBehavior,
        CacheBehaviors: { Quantity: 1, Items: [apiBehavior] },
      },
    }));
    distId = created.Distribution!.Id!;
    distDomainName = created.Distribution!.DomainName!;
  }

  // OAC bucket policy on web bucket
  await s3.send(new PutBucketPolicyCommand({
    Bucket: LOCAL.webBucket,
    Policy: JSON.stringify({
      Version: "2012-10-17",
      Statement: [{
        Effect: "Allow",
        Principal: { Service: "cloudfront.amazonaws.com" },
        Action: "s3:GetObject",
        Resource: `arn:aws:s3:::${LOCAL.webBucket}/*`,
        Condition: { StringEquals: { "AWS:SourceArn": `arn:aws:cloudfront::${LOCAL.account}:distribution/${distId}` } },
      }],
    }),
  }));

  // Allow both Vite dev (:5173) and CloudFront (*.cloudfront.localhost:4566) to PUT/GET presigned URLs.
  const endpointOrigin = new URL(LOCAL.hostEndpoint);
  const dashboardUrl = `${endpointOrigin.protocol}//${distId.toLowerCase()}.cloudfront.localhost:${endpointOrigin.port || "4566"}`;
  await s3.send(new PutBucketCorsCommand({
    Bucket: LOCAL.bucket,
    CORSConfiguration: {
      CORSRules: [{
        AllowedMethods: ["PUT", "GET"],
        AllowedOrigins: ["http://localhost:5173", dashboardUrl, `https://${distDomainName}`],
        AllowedHeaders: ["content-type"],
        MaxAgeSeconds: 3000,
      }],
    },
  }));

  ok(`distribution ${distId} -> ${dashboardUrl}`);
  return { distId, distDomainName, dashboardUrl };
}

async function ecsDefinitions(adminSecretArn: string) {
  step(`ECS cluster ${LOCAL.clusterName} + task definitions`);
  for (const logGroupName of [LOCAL.apiLogGroup, LOCAL.workerLogGroup]) {
    await ignore(cwLogs.send(new CreateLogGroupCommand({ logGroupName })), "ResourceAlreadyExistsException");
  }
  await ecs.send(new CreateClusterCommand({ clusterName: LOCAL.clusterName }));

  const commonEnv = [
    { name: "AWS_ENDPOINT_URL", value: LOCAL.containerEndpoint },
    { name: "AWS_REGION", value: LOCAL.region },
    { name: "AWS_ACCESS_KEY_ID", value: "test" },
    { name: "AWS_SECRET_ACCESS_KEY", value: "test" },
    { name: "BUCKET_NAME", value: LOCAL.bucket },
    { name: "TABLE_NAME", value: LOCAL.table },
    { name: "QUEUE_URL", value: `${LOCAL.containerEndpoint}/${LOCAL.account}/${LOCAL.queue}` },
    { name: "LOG_LEVEL", value: "debug" },
  ];

  const apiTd = await ecs.send(new RegisterTaskDefinitionCommand({
    family: LOCAL.apiServiceName,
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: "256",
    memory: "512",
    containerDefinitions: [{
      name: "api",
      image: "fpp-api:latest",
      essential: true,
      portMappings: [{ containerPort: 3000, protocol: "tcp" }],
      environment: [
        ...commonEnv,
        { name: "AWS_PUBLIC_ENDPOINT_URL", value: LOCAL.hostEndpoint },
        { name: "PORT", value: "3000" },
        { name: "DLQ_URL", value: `${LOCAL.containerEndpoint}/${LOCAL.account}/${LOCAL.dlq}` },
      ],
      secrets: [{ name: "ADMIN_TOKEN", valueFrom: adminSecretArn }],
      logConfiguration: {
        logDriver: "awslogs",
        options: { "awslogs-group": LOCAL.apiLogGroup, "awslogs-region": LOCAL.region, "awslogs-stream-prefix": "api" },
      },
    }],
  }));

  const workerTd = await ecs.send(new RegisterTaskDefinitionCommand({
    family: LOCAL.workerServiceName,
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: "256",
    memory: "512",
    containerDefinitions: [{
      name: "worker",
      image: "fpp-worker:latest",
      essential: true,
      environment: [
        ...commonEnv,
        { name: "MAX_RECEIVES", value: String(LOCAL.maxReceives) },
        { name: "RETRY_BACKOFF_SECONDS", value: "5" },
        { name: "WORKER_CONCURRENCY", value: "2" },
      ],
      logConfiguration: {
        logDriver: "awslogs",
        options: { "awslogs-group": LOCAL.workerLogGroup, "awslogs-region": LOCAL.region, "awslogs-stream-prefix": "worker" },
      },
    }],
  }));

  ok(`registered ${apiTd.taskDefinition!.family}:${apiTd.taskDefinition!.revision}, ${workerTd.taskDefinition!.family}:${workerTd.taskDefinition!.revision}`);
  return {
    apiTaskDefArn: apiTd.taskDefinition!.taskDefinitionArn!,
    workerTaskDefArn: workerTd.taskDefinition!.taskDefinitionArn!,
  };
}

async function upsertEcsService(opts: {
  serviceName: string;
  taskDefinition: string;
  subnetIds: string[];
  securityGroupId: string;
  loadBalancers?: Array<{ targetGroupArn: string; containerName: string; containerPort: number }>;
}) {
  const existing = await ecs.send(new DescribeServicesCommand({
    cluster: LOCAL.clusterName,
    services: [opts.serviceName],
  }));
  const svc = existing.services?.[0];
  if (svc && svc.status === "ACTIVE") {
    await ecs.send(new UpdateServiceCommand({
      cluster: LOCAL.clusterName,
      service: opts.serviceName,
      taskDefinition: opts.taskDefinition,
      desiredCount: 1,
      forceNewDeployment: true,
    }));
  } else {
    await ecs.send(new CreateServiceCommand({
      cluster: LOCAL.clusterName,
      serviceName: opts.serviceName,
      taskDefinition: opts.taskDefinition,
      desiredCount: 1,
      launchType: "FARGATE",
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: opts.subnetIds,
          securityGroups: [opts.securityGroupId],
          assignPublicIp: "DISABLED",
        },
      },
      ...(opts.loadBalancers ? { loadBalancers: opts.loadBalancers } : {}),
    }));
  }
}

async function ecsServices(
  net: Awaited<ReturnType<typeof network>>,
  alb: Awaited<ReturnType<typeof loadBalancer>>,
  tds: Awaited<ReturnType<typeof ecsDefinitions>>,
) {
  step("Starting ECS services on Floci");
  await upsertEcsService({
    serviceName: LOCAL.apiServiceName,
    taskDefinition: tds.apiTaskDefArn,
    subnetIds: net.privateSubnets,
    securityGroupId: net.apiSgId,
    loadBalancers: [{ targetGroupArn: alb.targetGroupArn, containerName: "api", containerPort: 3000 }],
  });
  await upsertEcsService({
    serviceName: LOCAL.workerServiceName,
    taskDefinition: tds.workerTaskDefArn,
    subnetIds: net.privateSubnets,
    securityGroupId: net.workerSgId,
  });
  ok(`${LOCAL.apiServiceName} + ${LOCAL.workerServiceName} active in ${LOCAL.clusterName}`);
}

async function main() {
  const startEcs = process.argv.includes("--ecs");
  await waitForEmulator();
  await dataBucket();
  await webBucket();
  await table();
  await queues();
  const { admin, originVerify } = await secretSetup();
  const arn = await ingestFunction();
  await rule(arn);
  const net = await network();
  const alb = await loadBalancer(net, originVerify.value);
  const cf = await distributionSetup(originVerify.value);
  const tds = await ecsDefinitions(admin.arn);

  const outputsDir = path.join(ROOT, ".build");
  fs.mkdirSync(outputsDir, { recursive: true });
  fs.writeFileSync(path.join(outputsDir, "local-outputs.json"), JSON.stringify({
    DashboardUrl: cf.dashboardUrl,
    CloudFrontDistributionId: cf.distId,
    CloudFrontDomainName: cf.distDomainName,
    AlbDirectUrl: LOCAL.albDirectUrl,
    AlbDnsName: alb.albDnsName,
    VpcId: net.vpcId,
    ClusterName: LOCAL.clusterName,
    ApiServiceName: LOCAL.apiServiceName,
    WorkerServiceName: LOCAL.workerServiceName,
    LogGroups: `${LOCAL.apiLogGroup},${LOCAL.workerLogGroup},/aws/lambda/${LOCAL.functionName}`,
  }, null, 2));

  if (startEcs) {
    await ecsServices(net, alb, tds);
    console.log(`\nDone (Floci ECS + ALB + CloudFront + VPC). Dashboard: ${cf.dashboardUrl}\n`);
  } else {
    console.log(`\nDone. Next: npm run local:apps (Vite HMR) or npm run local:ecs (Floci ECS + CloudFront at ${cf.dashboardUrl})\n`);
  }
}

main().catch((err) => {
  console.error("\nBootstrap failed:", err);
  process.exit(1);
});
