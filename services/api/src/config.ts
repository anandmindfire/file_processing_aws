import { DEFAULT_MAX_UPLOAD_BYTES, intEnv, optionalEnv, requireEnv } from "@fpp/shared";

export interface ApiConfig {
  port: number;
  bucketName: string;
  tableName: string;
  queueUrl: string;
  dlqUrl?: string;
  maxUploadBytes: number;
  presignSeconds: number;
  /** Injected from Secrets Manager on ECS (ecs.Secret), from .env locally. */
  adminToken?: string;
}

export function loadConfig(): ApiConfig {
  return {
    port: intEnv("PORT", 3000),
    bucketName: requireEnv("BUCKET_NAME"),
    tableName: requireEnv("TABLE_NAME"),
    queueUrl: requireEnv("QUEUE_URL"),
    dlqUrl: optionalEnv("DLQ_URL"),
    maxUploadBytes: intEnv("MAX_UPLOAD_BYTES", DEFAULT_MAX_UPLOAD_BYTES),
    presignSeconds: intEnv("PRESIGN_SECONDS", 300), // 5 minutes, as required
    adminToken: optionalEnv("ADMIN_TOKEN"),
  };
}
