import { JobRepository, createDocClient, createLogger, createS3Client, createSqsClient } from "@fpp/shared";
import { loadConfig } from "./config.js";
import { Poller } from "./poller.js";

async function main() {
  const config = loadConfig();
  const logger = createLogger("worker");
  const poller = new Poller({
    config,
    logger,
    sqs: createSqsClient(),
    s3: createS3Client(),
    jobs: new JobRepository(createDocClient(), config.tableName),
  });

  // ECS gives the task 30s (stopTimeout) after SIGTERM: stop polling, finish work.
  process.on("SIGTERM", () => poller.stop());
  process.on("SIGINT", () => poller.stop());

  await poller.run();
  process.exit(0);
}

main().catch((err) => {
  console.error(JSON.stringify({ level: "fatal", service: "worker", msg: "worker crashed", err: String(err) }));
  process.exit(1);
});
