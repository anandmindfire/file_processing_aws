#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { FoundationStack } from "../lib/foundation-stack";
import { PlatformStack } from "../lib/platform-stack";

/**
 * Two stacks, deployed in order:
 *   1. FppFoundation: ECR repositories + budget alert. Images are pushed here.
 *   2. FppPlatform:   everything that runs. Needs -c imageTag=<git sha>.
 *
 *   npx cdk deploy FppFoundation -c alertEmail=you@example.com
 *   ./scripts/push-images.sh
 *   npx cdk deploy FppPlatform -c imageTag=$(git rev-parse --short HEAD) -c alertEmail=you@example.com
 *   npx cdk destroy --all
 */
const app = new cdk.App();

const local = String(app.node.tryGetContext("local")) === "true" || Boolean(process.env.AWS_ENDPOINT_URL);

// A concrete account/region is required for the CloudFront prefix-list lookup.
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT ?? (local ? "000000000000" : undefined),
  region: process.env.CDK_DEFAULT_REGION ?? (local ? "us-east-1" : undefined),
};
const prefix: string = app.node.tryGetContext("prefix") ?? "fpp";
const alertEmail: string | undefined = app.node.tryGetContext("alertEmail");
const imageTag: string = app.node.tryGetContext("imageTag") ?? "latest";
const monthlyBudgetUsd = Number(app.node.tryGetContext("monthlyBudgetUsd") ?? 20);
const singleAzEndpoints = String(app.node.tryGetContext("singleAzEndpoints")) === "true";
const skipCloudFront = String(app.node.tryGetContext("skipCloudFront")) === "true";
const domainName: string | undefined = app.node.tryGetContext("domainName");
const apiDomainName: string | undefined = app.node.tryGetContext("apiDomainName");
const acmCertificateArn: string | undefined = app.node.tryGetContext("acmCertificateArn");

const foundation = new FoundationStack(app, "FppFoundation", { env, prefix, alertEmail, monthlyBudgetUsd });

const platform = new PlatformStack(app, "FppPlatform", {
  env,
  prefix,
  alertEmail,
  imageTag,
  singleAzEndpoints,
  local,
  skipCloudFront,
  domainName,
  apiDomainName,
  acmCertificateArn,
  apiRepository: foundation.apiRepository,
  workerRepository: foundation.workerRepository,
});
platform.addStackDependency(foundation);

if (imageTag === "latest") {
  cdk.Annotations.of(platform).addWarning("No -c imageTag=<git sha> given; using 'latest'. Pass the commit SHA you pushed.");
}

cdk.Tags.of(app).add("project", prefix);
cdk.Tags.of(app).add("managed-by", "cdk");
