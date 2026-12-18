import * as fs from "node:fs";
import * as path from "node:path";
import * as cdk from "aws-cdk-lib";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";

const REPO_ROOT = path.join(__dirname, "../../..");
const API_PORT = 3000;
const MAX_RECEIVES = 3;

export interface PlatformStackProps extends cdk.StackProps {
  prefix: string;
  imageTag: string;
  alertEmail?: string;
  singleAzEndpoints: boolean;
  local?: boolean;
  skipCloudFront?: boolean;
  domainName?: string;
  apiDomainName?: string;
  acmCertificateArn?: string;
  apiRepository: ecr.IRepository;
  workerRepository: ecr.IRepository;
}

export class PlatformStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: PlatformStackProps) {
    super(scope, id, props);
    const { prefix } = props;
    const destroy = cdk.RemovalPolicy.DESTROY;

    // ───────────────────────────── Network ─────────────────────────────
    // Public subnets: only the ALB. Private isolated subnets: ECS tasks and
    // interface endpoints. No NAT Gateway: tasks reach AWS through endpoints.
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "private", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    const albSg = new ec2.SecurityGroup(this, "AlbSg", {
      vpc,
      description: props.skipCloudFront
        ? props.acmCertificateArn
          ? "ALB: HTTP/HTTPS direct"
          : "ALB: HTTP direct"
        : "ALB: HTTP from CloudFront only",
      allowAllOutbound: false,
    });
    const apiSg = new ec2.SecurityGroup(this, "ApiSg", { vpc, description: "API tasks: container port from the ALB only" });
    const workerSg = new ec2.SecurityGroup(this, "WorkerSg", { vpc, description: "Worker tasks: no inbound" });
    const endpointSg = new ec2.SecurityGroup(this, "EndpointSg", { vpc, description: "Interface endpoints: 443 from tasks", allowAllOutbound: false });

    if (props.local) {
      albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "Local HTTP (X-Origin-Verify enforced)");
      apiSg.addIngressRule(ec2.Peer.ipv4("172.16.0.0/12"), ec2.Port.tcp(API_PORT), "Floci in-process ALB proxy");
    } else if (props.skipCloudFront) {
      albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "Direct HTTP (CloudFront skipped)");
      if (props.acmCertificateArn) {
        albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "Direct HTTPS (ACM cert)");
      }
    } else {
      const cloudFrontPrefixList = ec2.PrefixList.fromLookup(this, "CloudFrontOriginFacing", {
        prefixListName: "com.amazonaws.global.cloudfront.origin-facing",
      });
      albSg.addIngressRule(ec2.Peer.prefixList(cloudFrontPrefixList.prefixListId), ec2.Port.tcp(80), "CloudFront origin-facing");
    }
    apiSg.addIngressRule(albSg, ec2.Port.tcp(API_PORT), "ALB to API");
    albSg.addEgressRule(apiSg, ec2.Port.tcp(API_PORT), "ALB to API tasks");
    endpointSg.addIngressRule(apiSg, ec2.Port.tcp(443), "API tasks to endpoints");
    endpointSg.addIngressRule(workerSg, ec2.Port.tcp(443), "Worker tasks to endpoints");

    if (!props.local) {
      // Gateway endpoints are free. S3 is also needed for ECR image layers.
      vpc.addGatewayEndpoint("S3Endpoint", { service: ec2.GatewayVpcEndpointAwsService.S3 });
      vpc.addGatewayEndpoint("DynamoDbEndpoint", { service: ec2.GatewayVpcEndpointAwsService.DYNAMODB });

      // Interface endpoints are billed per AZ per hour. singleAzEndpoints=true
      // halves that for a sandbox, at the cost of AZ resilience.
      const endpointSubnets: ec2.SubnetSelection = props.singleAzEndpoints
        ? { subnetType: ec2.SubnetType.PRIVATE_ISOLATED, availabilityZones: [vpc.availabilityZones[0]] }
        : { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };
      const interfaceEndpoints: Record<string, ec2.InterfaceVpcEndpointAwsService> = {
        EcrApi: ec2.InterfaceVpcEndpointAwsService.ECR,
        EcrDocker: ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER,
        Logs: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
        Sqs: ec2.InterfaceVpcEndpointAwsService.SQS,
        SecretsManager: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
      };
      for (const [name, service] of Object.entries(interfaceEndpoints)) {
        vpc.addInterfaceEndpoint(`${name}Endpoint`, {
          service,
          subnets: endpointSubnets,
          securityGroups: [endpointSg],
          open: false, // only the rules above, not the whole VPC CIDR
          privateDnsEnabled: true,
        });
      }
    }

    // ───────────────────────────── Storage ─────────────────────────────
    const dataBucket = new s3.Bucket(this, "DataBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      eventBridgeEnabled: true, // S3 -> EventBridge "Object Created" events
      lifecycleRules: [
        { id: "expire-uploads", prefix: "uploads/", expiration: cdk.Duration.days(7) },
        { id: "expire-outputs", prefix: "outputs/", expiration: cdk.Duration.days(7) },
        { id: "abort-incomplete", abortIncompleteMultipartUploadAfter: cdk.Duration.days(1) },
      ],
      removalPolicy: destroy,
      autoDeleteObjects: !props.local,
    });

    const webBucket = props.skipCloudFront
      ? undefined
      : new s3.Bucket(this, "WebBucket", {
          blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
          encryption: s3.BucketEncryption.S3_MANAGED,
          enforceSSL: true,
          removalPolicy: destroy,
          autoDeleteObjects: !props.local,
        });

    const table = new dynamodb.TableV2(this, "JobsTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      globalSecondaryIndexes: [
        {
          indexName: "gsi1",
          partitionKey: { name: "gsi1pk", type: dynamodb.AttributeType.STRING },
          sortKey: { name: "gsi1sk", type: dynamodb.AttributeType.STRING },
        },
      ],
      removalPolicy: destroy,
    });

    // ───────────────────────────── Queues ─────────────────────────────
    const dlq = new sqs.Queue(this, "JobsDlq", {
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
      removalPolicy: destroy,
    });
    const queue = new sqs.Queue(this, "JobsQueue", {
      // Longer than the worst-case processing time (seconds for <=10 MB files).
      visibilityTimeout: cdk.Duration.minutes(5),
      retentionPeriod: cdk.Duration.days(4),
      deadLetterQueue: { queue: dlq, maxReceiveCount: MAX_RECEIVES },
      enforceSSL: true,
      removalPolicy: destroy,
    });

    // ───────────────────────────── Secrets ─────────────────────────────
    const adminToken = new secretsmanager.Secret(this, "AdminToken", {
      description: "Bearer token for GET /api/admin/queues",
      generateSecretString: { passwordLength: 40, excludePunctuation: true },
      removalPolicy: destroy,
    });
    // Shared secret CloudFront adds to every /api request; the ALB rejects
    // requests without it (the prefix list alone allows ANY distribution).
    const originVerify = props.skipCloudFront
      ? undefined
      : new secretsmanager.Secret(this, "OriginVerify", {
          description: "X-Origin-Verify header value, CloudFront -> ALB",
          generateSecretString: { passwordLength: 32, excludePunctuation: true },
          removalPolicy: destroy,
        });

    // ─────────────────────── Ingest Lambda + EventBridge ───────────────────────
    const lambdaLogs = new logs.LogGroup(this, "IngestLogs", { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: destroy });
    // Own role instead of AWSLambdaBasicExecutionRole, which allows logs:* on "*".
    const ingestRole = new iam.Role(this, "IngestRole", { assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com") });
    lambdaLogs.grantWrite(ingestRole);

    const ingest = new nodejs.NodejsFunction(this, "IngestFunction", {
      entry: path.join(REPO_ROOT, "services/ingest-lambda/src/handler.ts"),
      handler: "handler",
      projectRoot: REPO_ROOT,
      depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      role: ingestRole,
      logGroup: lambdaLogs,
      environment: {
        TABLE_NAME: table.tableName,
        QUEUE_URL: queue.queueUrl,
        MAX_UPLOAD_BYTES: String(10 * 1024 * 1024),
        LOG_LEVEL: "info",
      },
      bundling: { target: "node22", sourceMap: true, format: nodejs.OutputFormat.CJS },
    });
    ingestRole.addToPolicy(new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [dataBucket.arnForObjects("uploads/*")] }));
    table.grant(ingestRole, "dynamodb:GetItem", "dynamodb:UpdateItem");
    queue.grantSendMessages(ingestRole);

    new events.Rule(this, "UploadCreatedRule", {
      description: "New objects under uploads/ in the data bucket",
      eventPattern: {
        source: ["aws.s3"],
        detailType: ["Object Created"],
        detail: {
          bucket: { name: [dataBucket.bucketName] },
          object: { key: [{ prefix: "uploads/" }] },
        },
      },
      targets: [new targets.LambdaFunction(ingest, { retryAttempts: 2, maxEventAge: cdk.Duration.hours(1) })],
    });

    // ───────────────────────────── ECS ─────────────────────────────
    const cluster = new ecs.Cluster(this, "Cluster", { vpc, clusterName: `${prefix}-cluster` });
    const privateSubnets: ec2.SubnetSelection = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };
    const runtimePlatform = {
      cpuArchitecture: props.local && process.arch === "arm64" ? ecs.CpuArchitecture.ARM64 : ecs.CpuArchitecture.X86_64,
      operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
    };
    const commonEnv: Record<string, string> = {
      BUCKET_NAME: dataBucket.bucketName,
      TABLE_NAME: table.tableName,
      QUEUE_URL: queue.queueUrl,
      LOG_LEVEL: props.local ? "debug" : "info",
      ...(props.local
        ? {
            AWS_ENDPOINT_URL: "http://floci:4566",
            AWS_REGION: "us-east-1",
            AWS_ACCESS_KEY_ID: "test",
            AWS_SECRET_ACCESS_KEY: "test",
          }
        : {}),
    };

    // API service
    const apiLogs = new logs.LogGroup(this, "ApiLogs", { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: destroy });
    const apiTask = new ecs.FargateTaskDefinition(this, "ApiTask", { cpu: 256, memoryLimitMiB: 512, runtimePlatform });
    apiTask.addContainer("api", {
      image: ecs.ContainerImage.fromEcrRepository(props.apiRepository, props.imageTag),
      portMappings: [{ containerPort: API_PORT }],
      environment: {
        ...commonEnv,
        PORT: String(API_PORT),
        DLQ_URL: dlq.queueUrl,
        ...(props.local ? { AWS_PUBLIC_ENDPOINT_URL: "http://localhost:4566" } : {}),
      },
      secrets: { ADMIN_TOKEN: ecs.Secret.fromSecretsManager(adminToken) },
      logging: ecs.LogDrivers.awsLogs({ logGroup: apiLogs, streamPrefix: "api" }),
    });
    const apiRole = apiTask.taskRole;
    // Presigned URLs are signed with the task role, so it needs these rights itself.
    apiRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:PutObject"], resources: [dataBucket.arnForObjects("uploads/*")] }));
    apiRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [dataBucket.arnForObjects("outputs/*")] }));
    table.grant(apiRole, "dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:Query");
    queue.grantSendMessages(apiRole);
    queue.grant(apiRole, "sqs:GetQueueAttributes");
    dlq.grant(apiRole, "sqs:GetQueueAttributes");

    const apiService = new ecs.FargateService(this, "ApiService", {
      cluster,
      taskDefinition: apiTask,
      desiredCount: 1,
      vpcSubnets: privateSubnets,
      assignPublicIp: false,
      securityGroups: [apiSg],
      circuitBreaker: { rollback: true },
      minHealthyPercent: 100,
      healthCheckGracePeriod: cdk.Duration.seconds(60),
    });

    // Worker service
    const workerLogs = new logs.LogGroup(this, "WorkerLogs", { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: destroy });
    const workerTask = new ecs.FargateTaskDefinition(this, "WorkerTask", { cpu: 256, memoryLimitMiB: 512, runtimePlatform });
    workerTask.addContainer("worker", {
      image: ecs.ContainerImage.fromEcrRepository(props.workerRepository, props.imageTag),
      environment: {
        ...commonEnv,
        MAX_RECEIVES: String(MAX_RECEIVES),
        WORKER_CONCURRENCY: "2",
        ...(props.local ? { RETRY_BACKOFF_SECONDS: "5" } : {}),
      },
      logging: ecs.LogDrivers.awsLogs({ logGroup: workerLogs, streamPrefix: "worker" }),
      stopTimeout: cdk.Duration.seconds(30),
    });
    const workerRole = workerTask.taskRole;
    workerRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [dataBucket.arnForObjects("uploads/*")] }));
    workerRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:PutObject"], resources: [dataBucket.arnForObjects("outputs/*")] }));
    table.grant(workerRole, "dynamodb:GetItem", "dynamodb:UpdateItem");
    queue.grantConsumeMessages(workerRole);

    new ecs.FargateService(this, "WorkerService", {
      cluster,
      taskDefinition: workerTask,
      desiredCount: 1,
      vpcSubnets: privateSubnets,
      assignPublicIp: false,
      securityGroups: [workerSg],
      circuitBreaker: { rollback: true },
      minHealthyPercent: 0, // a single worker may stop before its replacement starts
    });

    // ───────────────────────────── ALB ─────────────────────────────
    const alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
      vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: albSg,
    });
    const apiTargets = new elbv2.ApplicationTargetGroup(this, "ApiTargets", {
      vpc,
      port: API_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      targets: [apiService],
      healthCheck: { path: "/health", healthyHttpCodes: "200", interval: cdk.Duration.seconds(15) },
      deregistrationDelay: cdk.Duration.seconds(15),
    });

    const customDomains = (props.domainName ?? "")
      .split(",")
      .map((d) => d.trim())
      .filter(Boolean);
    const apiDomains = (props.apiDomainName ?? "")
      .split(",")
      .map((d) => d.trim())
      .filter(Boolean);

    const addApiOnlyRules = (listener: elbv2.ApplicationListener) => {
      if (apiDomains.length === 0) return;
      listener.addAction("ApiDomainRoutes", {
        priority: 10,
        conditions: [
          elbv2.ListenerCondition.hostHeaders(apiDomains),
          elbv2.ListenerCondition.pathPatterns(["/api/*", "/api", "/health"]),
        ],
        action: elbv2.ListenerAction.forward([apiTargets]),
      });
      listener.addAction("ApiDomainNoDashboard", {
        priority: 20,
        conditions: [elbv2.ListenerCondition.hostHeaders(apiDomains)],
        action: elbv2.ListenerAction.fixedResponse(404, {
          contentType: "application/json",
          messageBody: JSON.stringify({ error: "not_found", message: "Route not found" }),
        }),
      });
    };

    let dashboardUrl: string;
    if (props.skipCloudFront) {
      if (props.acmCertificateArn) {
        const httpsListener = alb.addListener("Https", {
          port: 443,
          open: false,
          certificates: [elbv2.ListenerCertificate.fromArn(props.acmCertificateArn)],
          defaultAction: elbv2.ListenerAction.forward([apiTargets]),
        });
        addApiOnlyRules(httpsListener);
        alb.addListener("Http", {
          port: 80,
          open: false,
          defaultAction: elbv2.ListenerAction.redirect({
            protocol: "HTTPS",
            port: "443",
            permanent: true,
          }),
        });
        dashboardUrl = customDomains[0] ? `https://${customDomains[0]}` : `https://${alb.loadBalancerDnsName}`;
      } else {
        const httpListener = alb.addListener("Http", {
          port: 80,
          open: false,
          defaultAction: elbv2.ListenerAction.forward([apiTargets]),
        });
        addApiOnlyRules(httpListener);
        dashboardUrl = customDomains[0] ? `http://${customDomains[0]}` : `http://${alb.loadBalancerDnsName}`;
      }
      dataBucket.addCorsRule({
        allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET],
        allowedOrigins: [
          "http://localhost:5173",
          `http://${alb.loadBalancerDnsName}`,
          ...customDomains.flatMap((d) => [`https://${d}`, `http://${d}`]),
        ],
        allowedHeaders: ["content-type"],
        maxAge: 3000,
      });
    } else {
      const listener = alb.addListener("Http", {
        port: 80,
        open: false, // ingress comes only from the CloudFront prefix-list rule
        defaultAction: elbv2.ListenerAction.fixedResponse(403, { contentType: "text/plain", messageBody: "Forbidden" }),
      });
      listener.addAction("FromCloudFront", {
        priority: 10,
        conditions: [elbv2.ListenerCondition.httpHeader("X-Origin-Verify", [originVerify!.secretValue.unsafeUnwrap()])],
        action: elbv2.ListenerAction.forward([apiTargets]),
      });

      // ───────────────────────────── CloudFront ─────────────────────────────
      // SPA routing on the default (S3) behaviour only, so API 404s stay JSON.
      const spaRewrite = new cloudfront.Function(this, "SpaRewrite", {
        runtime: cloudfront.FunctionRuntime.JS_2_0,
        code: cloudfront.FunctionCode.fromInline(
          "function handler(event){var r=event.request;if(r.uri.indexOf('.')===-1){r.uri='/index.html';}return r;}",
        ),
      });

      const distribution = new cloudfront.Distribution(this, "Distribution", {
        comment: `${prefix} dashboard + API`,
        defaultRootObject: "index.html",
        priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
        defaultBehavior: {
          origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket!),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          functionAssociations: [{ function: spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
        },
        additionalBehaviors: {
          "/api/*": {
            origin: new origins.HttpOrigin(props.local ? "127.0.0.1" : alb.loadBalancerDnsName, {
              protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
              customHeaders: { "X-Origin-Verify": originVerify!.secretValue.unsafeUnwrap() },
            }),
            viewerProtocolPolicy: props.local ? cloudfront.ViewerProtocolPolicy.ALLOW_ALL : cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
            cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
            originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          },
        },
      });

      const localDashboardUrl = cdk.Fn.sub("http://${DistId}.cloudfront.localhost:4566", {
        DistId: distribution.distributionId,
      });
      dashboardUrl = props.local ? localDashboardUrl : `https://${distribution.distributionDomainName}`;

      // The browser PUTs straight to the data bucket, from the CloudFront origin.
      dataBucket.addCorsRule({
        allowedMethods: [s3.HttpMethods.PUT],
        allowedOrigins: props.local
          ? ["http://localhost:5173", localDashboardUrl, `https://${distribution.distributionDomainName}`]
          : [`https://${distribution.distributionDomainName}`],
        allowedHeaders: ["content-type"],
        maxAge: 3000,
      });

      const webDist = path.join(REPO_ROOT, "apps/web/dist");
      if (fs.existsSync(path.join(webDist, "index.html"))) {
        new s3deploy.BucketDeployment(this, "DeployWeb", {
          sources: [s3deploy.Source.asset(webDist)],
          destinationBucket: webBucket!,
          distribution,
          distributionPaths: ["/*"],
        });
      } else {
        cdk.Annotations.of(this).addWarning("apps/web/dist not found: run `npm run build -w apps/web` before deploying.");
      }
    }

    // ───────────────────────────── Alarms ─────────────────────────────
    const alarmTopic = new sns.Topic(this, "AlarmTopic", { displayName: `${prefix} alarms` });
    if (props.alertEmail) alarmTopic.addSubscription(new subs.EmailSubscription(props.alertEmail));
    const notify = new cwActions.SnsAction(alarmTopic);

    const dlqAlarm = new cloudwatch.Alarm(this, "DlqNotEmpty", {
      alarmName: `${prefix}-dlq-not-empty`,
      alarmDescription: "A job failed all attempts and is in the dead-letter queue",
      metric: dlq.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(1), statistic: "Maximum" }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    dlqAlarm.addAlarmAction(notify);

    const lambdaAlarm = new cloudwatch.Alarm(this, "IngestErrors", {
      alarmName: `${prefix}-ingest-lambda-errors`,
      alarmDescription: "The ingest Lambda threw an error",
      metric: ingest.metricErrors({ period: cdk.Duration.minutes(1), statistic: "Sum" }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    lambdaAlarm.addAlarmAction(notify);

    // ───────────────────────────── Outputs ─────────────────────────────
    const out = (name: string, value: string) => new cdk.CfnOutput(this, name, { value });
    out("DashboardUrl", dashboardUrl);
    if (props.skipCloudFront && apiDomains[0]) {
      out("ApiUrl", `${props.acmCertificateArn ? "https" : "http"}://${apiDomains[0]}`);
    }
    out("AlbDnsName", alb.loadBalancerDnsName);
    out("DataBucketName", dataBucket.bucketName);
    out("JobsTableName", table.tableName);
    out("QueueUrl", queue.queueUrl);
    out("DlqUrl", dlq.queueUrl);
    out("AdminTokenSecretArn", adminToken.secretArn);
    out("LogGroups", [apiLogs.logGroupName, workerLogs.logGroupName, lambdaLogs.logGroupName].join(","));
    out("ClusterName", cluster.clusterName);
  }
}
