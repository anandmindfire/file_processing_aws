# Emulator compatibility log

The assignment asks you to record which emulator you used, its version, and anything that behaved differently from AWS. Fill this in as you test. The "known differences" section lists what is already expected, so you can confirm or correct it.

## Environment

| Field | Value |
| --- | --- |
| Emulator | Floci |
| Image | `floci/floci:2.7.0` |
| Host OS and Docker version | macOS (`darwin/arm64`), Docker Desktop 4.33.0 (Engine `27.1.1`) |
| Date tested | 2026-12-16 |
| AWS Region used for comparison | _fill in_ |

## Known differences (expected before testing)

| Area | Local behaviour | AWS behaviour | Impact on this project |
| --- | --- | --- | --- |
| IAM | Not enforced by default; when enabled, only action-level checks are reliable | Every call is evaluated against the role's policies | Permission bugs only show up on AWS. Test there early. |
| SigV4 signatures | Not validated by default | Validated, including presigned URL expiry | Expired or tampered presigned URLs only fail on AWS |
| VPC & security groups | Enforced on ECS `awsvpc` tasks via `nftables` (`FLOCI_NETWORK_SECURITY_GROUP_ENFORCEMENT_ENABLED=true`). In Compose mode (`local:apps`), all containers share `fpp-net`. | Enforced at ENI level | Worker inbound drop and API port 3000 rules work locally; VPC endpoints/NACLs/prefix lists are tested on AWS |
| ECS, ALB, CloudFront | Emulated in Floci (`local:ecs`) or replaced by Compose + Vite proxy (`local:apps`) | Real managed services | Health checks, `X-Origin-Verify` 403/forward, Secrets Manager injection, and S3 OAC work in Floci; CloudFront TLS/edge caching is tested on AWS |
| Lambda SDK | Bundled into the zip by the bootstrap script | Provided by the Node.js 22 runtime (CDK leaves `@aws-sdk/*` out of the bundle) | SDK versions can differ slightly |
| Endpoint injection | Floci injects `AWS_ENDPOINT_URL` into the Lambda container | Not set | Same handler code in both |
| CloudWatch alarms | Not created locally | `DlqNotEmpty`, `IngestErrors` | Verify alarms on AWS; locally, check the DLQ depth directly |
| S3 lifecycle | May be accepted but not executed | Objects expire after 7 days | No functional impact |
| State | In memory, lost on restart | Durable | Re-run `npm run local:bootstrap` after a restart |

## Observed differences

Add one row per finding. Include the exact command or test that showed it.

| Date | Area | What happened locally | What happened on AWS | Workaround or note |
| --- | --- | --- | --- | --- |
| 2026-12-16 | ALB + `nftables` SG enforcement | Floci's ELBv2 proxy runs inside the Floci container (`fpp-net` / Docker bridge) rather than in a separate container attached to `albSg`, so `apiSg` referencing `albSg` alone caused `504 Gateway timeout` when `FLOCI_NETWORK_SECURITY_GROUP_ENFORCEMENT_ENABLED=true`. | ALB ENIs carry `albSg` and match the SG-to-SG rule. | `scripts/local-bootstrap.ts` authorizes `172.16.0.0/12` on TCP `3000` in `fpp-local-api-sg` alongside `albSg`; `fpp-local-worker-sg` retains zero inbound rules. |
| 2026-12-16 | CloudFront custom origin -> ALB | Floci's generated ALB DNS (`*.elb.floci`) returned `UnknownHostException` inside the Floci container, and `127.0.0.1` was blocked by default as a private origin host (`502 Bad Gateway`). | CloudFront resolves the ALB public DNS name directly. | Pointed the local CloudFront `/api/*` origin at `127.0.0.1:80` and set `FLOCI_SERVICES_CLOUDFRONT_ALLOWED_PRIVATE_ORIGIN_HOSTS=127.0.0.1,localhost,floci`. |
| 2026-12-16 | CloudFront viewer URL & SPA Function | `http://<dist-id>.cloudfront.localhost:4566/` served `index.html` via OAC (`200`), and `/api/*` forwarded with `X-Origin-Verify` (`200`), while `GET /jobs/123` returned `404` even with `fpp-local-spa-rewrite` published in `FunctionAssociations`. | CloudFront Functions rewrite extensionless routes to `/index.html` at viewer-request. | Recorded as a control-plane-only function association in Floci `2.7.0`; `DefaultRootObject` (`/`) works normally. |
| 2026-12-16 | CDK `PrefixList.fromLookup` (`CloudFrontOriginFacing`) | `cdk synth` failed against Floci with `ListResources is not supported for resource type AWS::EC2::PrefixList`. | Cloud Control API returns the AWS-managed CloudFront prefix list ID. | In `-c local=true`, `PlatformStack` allows TCP `80` from `0.0.0.0/0` on `AlbSg` (still gated by `X-Origin-Verify`). |
| 2026-12-16 | CDK `Custom::S3AutoDeleteObjects` | `autoDeleteObjects: true` failed during `FppPlatform` CloudFormation create with `connect ECONNREFUSED 172.18.0.2:443` inside the custom resource Lambda. | Custom resource calls S3 over HTTPS (`443`) to tag the bucket. | In `-c local=true`, `PlatformStack` disables `autoDeleteObjects` and VPC endpoints (`local:down` destroys Floci's in-memory state); `BucketDeployment`, `BucketNotificationsHandler`, ECS, ALB, CloudFront, CloudWatch alarms, and SNS all deployed cleanly (78/78 resources). |

## Second check: AWS Emulator

If you also run the smoke test against AWS's own emulator, record its version and results here. Remember it uses HTTPS on `127.0.0.1:9297` with a self-signed certificate (set `NODE_EXTRA_CA_CERTS`), has no IAM evaluation, supports one Region, and keeps data only in memory.

| Field | Value |
| --- | --- |
| Version | _fill in_ |
| Smoke test result | _fill in_ |
| Differences from Floci | _fill in_ |
