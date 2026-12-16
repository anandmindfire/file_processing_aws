/**
 * Deploys the real AWS CDK stacks (FppFoundation + FppPlatform) locally into Floci
 * (`-c local=true`), builds the web app and API/worker images, and waits for
 * CloudFront -> ALB -> ECS API to become healthy.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { LOCAL } from "./local-config.js";

const ROOT = path.join(import.meta.dirname, "..");
const CDK_DIR = path.join(ROOT, "infra/cdk");
const COMPOSE = ["-f", path.join(ROOT, "infra/local/docker-compose.yml")];

const cdkEnv: NodeJS.ProcessEnv = {
  ...process.env,
  AWS_ENDPOINT_URL: LOCAL.hostEndpoint,
  AWS_DEFAULT_REGION: LOCAL.region,
  AWS_REGION: LOCAL.region,
  AWS_ACCESS_KEY_ID: "test",
  AWS_SECRET_ACCESS_KEY: "test",
  CDK_DEFAULT_ACCOUNT: LOCAL.account,
  CDK_DEFAULT_REGION: LOCAL.region,
};

function run(cmd: string, args: string[], cwd = ROOT, env = process.env) {
  execFileSync(cmd, args, { cwd, env, stdio: "inherit" });
}

async function waitForDashboard(dashboardUrl: string, albDirectUrl: string) {
  console.log(`\n▸ Waiting for CDK CloudFront -> ALB -> ECS API at ${dashboardUrl}`);
  for (let i = 0; i < 45; i++) {
    try {
      const [cfRes, apiRes, albRes] = await Promise.all([
        fetch(`${dashboardUrl}/`),
        fetch(`${dashboardUrl}/api/jobs`),
        fetch(`${albDirectUrl}/api/jobs`),
      ]);
      if (cfRes.ok && apiRes.ok && albRes.status === 403) {
        console.log(`  ✓ CloudFront web (OAC + BucketDeployment): ${cfRes.status}`);
        console.log(`  ✓ CloudFront /api/* -> ALB -> ECS API: ${apiRes.status}`);
        console.log(`  ✓ Direct ALB without X-Origin-Verify: ${albRes.status} Forbidden`);
        return;
      }
    } catch {
      // ECS container or ALB target still starting
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Timed out waiting for ${dashboardUrl}/api/jobs to become ready`);
}

async function main() {
  const imageTag = process.env.IMAGE_TAG ?? "local";

  console.log("▸ Building web app (apps/web/dist) for CDK BucketDeployment");
  run("npm", ["run", "build", "--workspace", "apps/web"]);

  console.log("\n▸ Building API and worker images and tagging for Floci ECR");
  run("docker", ["compose", ...COMPOSE, "build", "api", "worker"]);
  run("docker", ["tag", "fpp-api:latest", `${LOCAL.account}.dkr.ecr.${LOCAL.region}.amazonaws.com/fpp-api:${imageTag}`]);
  run("docker", ["tag", "fpp-worker:latest", `${LOCAL.account}.dkr.ecr.${LOCAL.region}.amazonaws.com/fpp-worker:${imageTag}`]);

  console.log("\n▸ Ensuring Floci is running and stopping Compose app containers");
  run("docker", ["compose", ...COMPOSE, "up", "-d", "floci"]);
  run("docker", ["compose", ...COMPOSE, "stop", "api", "worker", "web"]);

  console.log("\n▸ Bootstrapping CDK environment in Floci");
  run("npx", ["cdk", "bootstrap", `aws://${LOCAL.account}/${LOCAL.region}`], CDK_DIR, cdkEnv);

  console.log("\n▸ Deploying FppFoundation to Floci");
  run("npx", ["cdk", "deploy", "FppFoundation", "--require-approval", "never", "-c", "local=true"], CDK_DIR, cdkEnv);

  console.log("\n▸ Deploying FppPlatform to Floci");
  run(
    "npx",
    [
      "cdk", "deploy", "FppPlatform",
      "--require-approval", "never",
      "-c", "local=true",
      "-c", `imageTag=${imageTag}`,
      "--outputs-file", "../../cdk-outputs.json",
    ],
    CDK_DIR,
    cdkEnv,
  );

  const outputs = JSON.parse(fs.readFileSync(path.join(ROOT, "cdk-outputs.json"), "utf8")) as {
    FppPlatform: { DashboardUrl: string; ClusterName: string; QueueUrl: string; DlqUrl: string };
  };
  await waitForDashboard(outputs.FppPlatform.DashboardUrl, LOCAL.albDirectUrl);

  console.log(`\nReady (CDK on Floci):`);
  console.log(`  Dashboard (CloudFront): ${outputs.FppPlatform.DashboardUrl}`);
  console.log(`  Direct ALB (expects 403): ${LOCAL.albDirectUrl}/api/jobs`);
  console.log(`  Smoke test: npm run local:smoke\n`);
}

main().catch((err) => {
  console.error("\nlocal:cdk failed:", err);
  process.exit(1);
});
