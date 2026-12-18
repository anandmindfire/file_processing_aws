import fs from "node:fs";
import path from "node:path";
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

  registerStaticWebFallback(app);

  return app;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function resolveWebRoot(): string | undefined {
  const candidates = [
    process.env.WEB_DIST_DIR,
    path.resolve(process.cwd(), "public"),
    process.argv[1] ? path.resolve(path.dirname(process.argv[1]), "public") : undefined,
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, "index.html"))) {
      return path.resolve(dir);
    }
  }
  return undefined;
}

function registerStaticWebFallback(app: FastifyInstance): void {
  const webRoot = resolveWebRoot();
  if (!webRoot) return;

  const indexHtmlPath = path.join(webRoot, "index.html");
  app.setNotFoundHandler((request, reply) => {
    const rawPath = request.url.split("?")[0] ?? "/";
    if (
      (request.method !== "GET" && request.method !== "HEAD") ||
      rawPath === "/health" ||
      rawPath === "/api" ||
      rawPath.startsWith("/api/")
    ) {
      return reply.status(404).send({ error: "not_found", message: "Route not found" });
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      return reply.status(400).send({ error: "invalid_request", message: "Malformed URL path" });
    }

    const relative = decodedPath.replace(/^\/+/, "");
    const candidate = path.resolve(webRoot, relative);
    if (candidate !== webRoot && !candidate.startsWith(`${webRoot}${path.sep}`)) {
      return reply.status(404).send({ error: "not_found", message: "Not found" });
    }

    if (relative && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const ext = path.extname(candidate).toLowerCase();
      reply.type(MIME_TYPES[ext] ?? "application/octet-stream");
      reply.header(
        "Cache-Control",
        relative.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      );
      return request.method === "HEAD" ? reply.send() : reply.send(fs.createReadStream(candidate));
    }

    if (relative.startsWith("assets/") || path.extname(relative)) {
      return reply.status(404).send({ error: "not_found", message: "Asset not found" });
    }

    reply.type("text/html; charset=utf-8");
    reply.header("Cache-Control", "no-cache");
    return request.method === "HEAD" ? reply.send() : reply.send(fs.createReadStream(indexHtmlPath));
  });
}
