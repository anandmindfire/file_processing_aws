import { buildApp, createDeps } from "./app.js";
import { loadConfig } from "./config.js";

async function main() {
  const config = loadConfig();
  const deps = createDeps(config);
  const app = buildApp(deps);

  // ECS sends SIGTERM on deploys/scale-in; finish in-flight requests first.
  const shutdown = async (signal: string) => {
    deps.logger.info({ signal }, "shutting down");
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ host: "0.0.0.0", port: config.port });
  deps.logger.info({ port: config.port, local: Boolean(process.env.AWS_ENDPOINT_URL) }, "api started");
}

main().catch((err) => {
  console.error(JSON.stringify({ level: "fatal", service: "api", msg: "failed to start", err: String(err) }));
  process.exit(1);
});
