/**
 * Runs the full local stack inside Floci (ECS Fargate tasks in the emulated VPC
 * behind the ALB and CloudFront distribution) instead of Docker Compose app containers.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.join(import.meta.dirname, "..");
const COMPOSE = ["-f", path.join(ROOT, "infra/local/docker-compose.yml")];

function run(cmd: string, args: string[]) {
  execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
}

async function waitForDashboard(dashboardUrl: string, albDirectUrl: string) {
  console.log(`\n▸ Waiting for CloudFront -> ALB -> ECS API at ${dashboardUrl}`);
  for (let i = 0; i < 45; i++) {
    try {
      const [cfRes, apiRes, albRes] = await Promise.all([
        fetch(`${dashboardUrl}/`),
        fetch(`${dashboardUrl}/api/jobs`),
        fetch(`${albDirectUrl}/api/jobs`),
      ]);
      if (cfRes.ok && apiRes.ok && albRes.status === 403) {
        console.log(`  ✓ CloudFront web (OAC): ${cfRes.status}`);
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
  console.log("▸ Building web app (apps/web/dist) for CloudFront S3 origin");
  run("npm", ["run", "build", "--workspace", "apps/web"]);

  console.log("\n▸ Building API and worker images for Floci ECS");
  run("docker", ["compose", ...COMPOSE, "build", "api", "worker"]);

  console.log("\n▸ Ensuring Floci is running and stopping Compose app containers");
  run("docker", ["compose", ...COMPOSE, "up", "-d", "floci"]);
  run("docker", ["compose", ...COMPOSE, "stop", "api", "worker", "web"]);

  run("npx", ["tsx", "scripts/local-bootstrap.ts", "--ecs"]);

  const outputs = JSON.parse(fs.readFileSync(path.join(ROOT, ".build/local-outputs.json"), "utf8")) as {
    DashboardUrl: string;
    AlbDirectUrl: string;
  };
  await waitForDashboard(outputs.DashboardUrl, outputs.AlbDirectUrl);

  console.log(`\nReady:`);
  console.log(`  Dashboard (CloudFront): ${outputs.DashboardUrl}`);
  console.log(`  Direct ALB (expects 403): ${outputs.AlbDirectUrl}/api/jobs`);
  console.log(`  Smoke test: npm run local:smoke\n`);
}

main().catch((err) => {
  console.error("\nlocal:ecs failed:", err);
  process.exit(1);
});
