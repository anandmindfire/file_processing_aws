import type { FastifyPluginAsync } from "fastify";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { TransitionRejectedError, toPublicJob, type JobMessage } from "@fpp/shared";
import type { Deps } from "../app.js";

const JOB_ID_SCHEMA = { type: "string", pattern: "^[0-9a-f-]{36}$" } as const;

export const jobRoutes: FastifyPluginAsync<Deps> = async (app, deps) => {
  /** GET /api/jobs — most recent first (GSI query). The dashboard polls this. */
  app.get<{ Querystring: { limit?: number } }>(
    "/jobs",
    {
      schema: {
        querystring: {
          type: "object",
          properties: { limit: { type: "integer", minimum: 1, maximum: 100, default: 25 } },
        },
      },
    },
    async (request) => {
      const jobs = await deps.jobs.listRecent(request.query.limit ?? 25);
      return { jobs: jobs.map(toPublicJob) };
    },
  );

  /** GET /api/jobs/:jobId */
  app.get<{ Params: { jobId: string } }>(
    "/jobs/:jobId",
    { schema: { params: { type: "object", properties: { jobId: JOB_ID_SCHEMA } } } },
    async (request, reply) => {
      const job = await deps.jobs.get(request.params.jobId);
      if (!job) return reply.status(404).send({ error: "not_found", message: "No job with that id." });
      return { job: toPublicJob(job) };
    },
  );

  /** GET /api/jobs/:jobId/download — short-lived presigned GET for the output. */
  app.get<{ Params: { jobId: string } }>(
    "/jobs/:jobId/download",
    { schema: { params: { type: "object", properties: { jobId: JOB_ID_SCHEMA } } } },
    async (request, reply) => {
      const { jobId } = request.params;
      const job = await deps.jobs.get(jobId);
      if (!job) return reply.status(404).send({ error: "not_found", message: "No job with that id." });
      if (job.status !== "COMPLETED" || !job.outputKey) {
        return reply.status(409).send({ error: "not_ready", message: "The output is available once the job completes." });
      }
      const downloadName = job.outputKey.endsWith(".png")
        ? `${job.fileName.replace(/\.[^.]+$/, "")}-thumbnail.png`
        : `${job.fileName.replace(/\.[^.]+$/, "")}-metadata.json`;
      const url = await getSignedUrl(
        deps.presignS3,
        new GetObjectCommand({
          Bucket: deps.config.bucketName,
          Key: job.outputKey,
          ResponseContentDisposition: `attachment; filename="${downloadName}"`,
        }),
        { expiresIn: deps.config.presignSeconds },
      );
      request.log.child({ jobId }).info({ outputKey: job.outputKey }, "download url issued");
      return { url, fileName: downloadName, expiresInSeconds: deps.config.presignSeconds };
    },
  );

  /**
   * POST /api/jobs/:jobId/retry
   *
   * FAILED -> PENDING (conditional, so double-clicks are harmless), then put a
   * fresh message on the main queue. If sending fails we move it back to FAILED
   * so the job never sits in PENDING with no message behind it.
   */
  app.post<{ Params: { jobId: string } }>(
    "/jobs/:jobId/retry",
    { schema: { params: { type: "object", properties: { jobId: JOB_ID_SCHEMA } } } },
    async (request, reply) => {
      const { jobId } = request.params;
      const log = request.log.child({ jobId });
      const job = await deps.jobs.get(jobId);
      if (!job) return reply.status(404).send({ error: "not_found", message: "No job with that id." });
      if (job.status !== "FAILED") {
        return reply.status(409).send({ error: "not_failed", message: "Only failed jobs can be retried." });
      }
      if (job.failureStage === "validation") {
        return reply.status(409).send({
          error: "not_retryable",
          message: "This file was rejected when it was checked. Upload a valid PDF, PNG or JPG instead.",
        });
      }

      let updated;
      try {
        updated = await deps.jobs.transition(jobId, { to: "PENDING", remove: ["error", "failureStage"] });
      } catch (err) {
        if (err instanceof TransitionRejectedError) {
          return reply.status(409).send({ error: "conflict", message: "The job changed status. Refresh and try again." });
        }
        throw err;
      }

      const message: JobMessage = {
        jobId,
        bucket: deps.config.bucketName,
        key: job.inputKey,
        contentType: job.contentType,
        source: "retry",
      };
      try {
        await deps.sqs.send(new SendMessageCommand({ QueueUrl: deps.config.queueUrl, MessageBody: JSON.stringify(message) }));
      } catch (err) {
        log.error({ err }, "retry enqueue failed, reverting to FAILED");
        await deps.jobs.transition(jobId, {
          to: "FAILED",
          set: { error: "Retry could not be queued", failureStage: "processing" },
        });
        throw err;
      }

      log.info({ previousError: job.error }, "job retried");
      return reply.status(202).send({ job: toPublicJob(updated) });
    },
  );
};
