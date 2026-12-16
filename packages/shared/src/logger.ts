import pino, { type Logger } from "pino";

/**
 * JSON logger. Every line has `service`, and job-related lines carry `jobId`
 * (use `logger.child({ jobId })`). That single field is what lets you trace one
 * job across the API, the Lambda and the worker in CloudWatch Logs Insights.
 */
export function createLogger(service: string): Logger {
  return pino({
    level: process.env.LOG_LEVEL ?? "info",
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
    // Never let secrets reach the logs, even by accident.
    redact: {
      paths: ["adminToken", "headers.authorization", "req.headers.authorization", "*.ADMIN_TOKEN"],
      censor: "[redacted]",
    },
  });
}

export type { Logger };
