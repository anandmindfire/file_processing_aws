import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import {
  JobRepository,
  createDocClient,
  createLogger,
  createPresignS3Client,
  createSqsClient,
  type Logger,
} from "@fpp/shared";
import type { ApiConfig } from "./config.js";
import { uploadRoutes } from "./routes/uploads.js";
import { jobRoutes } from "./routes/jobs.js";
import { adminRoutes } from "./routes/admin.js";
import type { S3Client } from "@aws-sdk/client-s3";
import type { SQSClient } from "@aws-sdk/client-sqs";

/** Everything a route needs, created once and passed in (easy to fake in tests). */
export interface Deps {
  config: ApiConfig;
  jobs: JobRepository;
  presignS3: S3Client;
  sqs: SQSClient;
  logger: Logger;
}

export function createDeps(config: ApiConfig): Deps {
  return {
    config,
    jobs: new JobRepository(createDocClient(), config.tableName),
    presignS3: createPresignS3Client(),
    sqs: createSqsClient(),
    logger: createLogger("api"),
  };
}

export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({
    loggerInstance: deps.logger as FastifyBaseLogger,
    bodyLimit: 16 * 1024, // JSON only: the API never handles file bytes
    disableRequestLogging: false,
  });

  // ALB health check target. Kept outside /api so CloudFront never exposes it.
  app.get("/health", async () => ({ status: "ok" }));

  app.register(
    async (api) => {
      await api.register(uploadRoutes, deps);
      await api.register(jobRoutes, deps);
      await api.register(adminRoutes, deps);
    },
    { prefix: "/api" },
  );

  app.setErrorHandler((error: Error & { statusCode?: number; validation?: unknown }, request, reply) => {
    if (error.validation) {
      return reply.status(400).send({ error: "invalid_request", message: error.message });
    }
    request.log.error({ err: error }, "unhandled error");
    return reply.status(error.statusCode ?? 500).send({ error: "internal_error", message: "Something went wrong" });
  });

  return app;
}
