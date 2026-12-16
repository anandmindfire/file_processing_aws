import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { SUPPORTED_TYPES, isSupportedContentType, sanitizeFileName, toPublicJob, uploadKey } from "@fpp/shared";
import type { Deps } from "../app.js";

interface CreateUploadBody {
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

/**
 * POST /api/uploads
 *
 * 1. Validate name/type/size claimed by the browser (cheap early rejection).
 * 2. Create the job row (status PENDING) BEFORE the upload, so the Lambda
 *    always finds a row to update when the S3 event arrives.
 * 3. Return a presigned PUT URL. The browser sends the bytes straight to S3.
 *
 * The claimed size/type are re-checked by the ingest Lambda against the real
 * object, because a client can lie.
 */
export const uploadRoutes: FastifyPluginAsync<Deps> = async (app, deps) => {
  app.post<{ Body: CreateUploadBody }>(
    "/uploads",
    {
      schema: {
        body: {
          type: "object",
          required: ["fileName", "contentType", "sizeBytes"],
          additionalProperties: false,
          properties: {
            fileName: { type: "string", minLength: 1, maxLength: 255 },
            contentType: { type: "string", minLength: 1, maxLength: 100 },
            sizeBytes: { type: "integer", minimum: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const { fileName, contentType, sizeBytes } = request.body;

      if (!isSupportedContentType(contentType)) {
        return reply.status(415).send({
          error: "unsupported_type",
          message: `Upload a PDF, PNG or JPG. Got ${contentType}.`,
          supported: Object.keys(SUPPORTED_TYPES),
        });
      }
      if (sizeBytes > deps.config.maxUploadBytes) {
        return reply.status(413).send({
          error: "too_large",
          message: `Files can be up to ${Math.floor(deps.config.maxUploadBytes / 1024 / 1024)} MB.`,
        });
      }

      const jobId = randomUUID();
      const log = request.log.child({ jobId });
      const key = uploadKey(jobId, fileName);
      const job = await deps.jobs.create({ jobId, fileName: sanitizeFileName(fileName), contentType, inputKey: key });

      const uploadUrl = await getSignedUrl(
        deps.presignS3,
        new PutObjectCommand({ Bucket: deps.config.bucketName, Key: key, ContentType: contentType }),
        { expiresIn: deps.config.presignSeconds },
      );

      log.info({ key, contentType, sizeBytes }, "upload url issued");
      return reply.status(201).send({
        job: toPublicJob(job),
        upload: {
          url: uploadUrl,
          method: "PUT",
          // The signature covers Content-Type, so the browser must send exactly this.
          headers: { "Content-Type": contentType },
          expiresInSeconds: deps.config.presignSeconds,
        },
      });
    },
  );
};
