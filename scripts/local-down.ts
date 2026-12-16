/**
 * Tears down the local Docker Compose stack and removes any sibling containers
 * and VPC bridge networks spawned by Floci (Lambda, ECS tasks, SG helpers).
 */
import { execFileSync } from "node:child_process";
import * as path from "node:path";

const ROOT = path.join(import.meta.dirname, "..");

execFileSync("docker", ["compose", "-f", path.join(ROOT, "infra/local/docker-compose.yml"), "down", "-v"], {
  cwd: ROOT,
  stdio: "inherit",
});

const containers = execFileSync("docker", ["ps", "-aq", "--filter", "name=floci-aws-"], { encoding: "utf8" })
  .split(/\s+/)
  .filter(Boolean);
if (containers.length > 0) {
  execFileSync("docker", ["rm", "-f", ...containers], { stdio: "inherit" });
}

const networks = execFileSync("docker", ["network", "ls", "-q", "--filter", "name=floci-aws-vpc-"], { encoding: "utf8" })
  .split(/\s+/)
  .filter(Boolean);
if (networks.length > 0) {
  execFileSync("docker", ["network", "rm", ...networks], { stdio: "inherit" });
}
