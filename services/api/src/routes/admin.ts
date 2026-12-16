import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { GetQueueAttributesCommand } from "@aws-sdk/client-sqs";
import type { Deps } from "../app.js";

/**
 * GET /api/admin/queues — operator endpoint (curl, not the dashboard).
 * Protected by ADMIN_TOKEN, which on AWS comes from Secrets Manager via
 * ecs.Secret. Shows how many messages are waiting, in flight and dead-lettered.
 * If ADMIN_TOKEN is not configured the route answers 404.
 */
export const adminRoutes: FastifyPluginAsync<Deps> = async (app, deps) => {
  app.get("/admin/queues", async (request, reply) => {
    const expected = deps.config.adminToken;
    if (!expected) return reply.status(404).send({ error: "not_found" });

    const header = request.headers.authorization ?? "";
    const given = header.startsWith("Bearer ") ? header.slice(7) : "";
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return reply.status(401).send({ error: "unauthorized" });
    }

    const read = async (url: string | undefined) => {
      if (!url) return undefined;
      const out = await deps.sqs.send(
        new GetQueueAttributesCommand({
          QueueUrl: url,
          AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"],
        }),
      );
      return {
        waiting: Number(out.Attributes?.ApproximateNumberOfMessages ?? 0),
        inFlight: Number(out.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0),
      };
    };
    return { queue: await read(deps.config.queueUrl), deadLetterQueue: await read(deps.config.dlqUrl) };
  });
};
