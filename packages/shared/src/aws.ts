import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { optionalEnv } from "./config.js";

/**
 * THE ONE SWITCH
 * --------------
 * AWS_ENDPOINT_URL is set locally (http://floci:4566 inside Docker,
 * http://localhost:4566 on your host) and is NOT set on AWS. When it is unset
 * the SDK uses the real regional endpoints and the credentials of the ECS task
 * role / Lambda execution role.
 */
export function endpointUrl(): string | undefined {
  return optionalEnv("AWS_ENDPOINT_URL");
}

export function isLocal(): boolean {
  return endpointUrl() !== undefined;
}

function baseConfig(endpoint: string | undefined) {
  return {
    region: optionalEnv("AWS_REGION") ?? optionalEnv("AWS_DEFAULT_REGION") ?? "us-east-1",
    ...(endpoint ? { endpoint } : {}),
  };
}

/**
 * S3 uses path-style addressing (http://host:4566/bucket/key) only when an
 * endpoint is set: emulators can't resolve bucket.floci:4566 style hostnames.
 * On AWS we keep the default virtual-hosted style.
 */
export function createS3Client(endpoint: string | undefined = endpointUrl()): S3Client {
  const config: S3ClientConfig = { ...baseConfig(endpoint), forcePathStyle: endpoint !== undefined };
  return new S3Client(config);
}

/**
 * Presigned URLs are opened by the BROWSER, not by the API container.
 * Inside Docker the API reaches the emulator at http://floci:4566, but the
 * browser can only reach http://localhost:4566. AWS_PUBLIC_ENDPOINT_URL lets
 * us sign URLs for the host the browser can see. Unset on AWS.
 */
export function createPresignS3Client(): S3Client {
  return createS3Client(optionalEnv("AWS_PUBLIC_ENDPOINT_URL") ?? endpointUrl());
}

export function createSqsClient(): SQSClient {
  return new SQSClient(baseConfig(endpointUrl()));
}

export function createDocClient(): DynamoDBDocumentClient {
  const client = new DynamoDBClient(baseConfig(endpointUrl()));
  return DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });
}
