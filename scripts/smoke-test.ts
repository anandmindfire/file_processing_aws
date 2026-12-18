/**
 * End-to-end check against a running stack:
 *   - Explicit API_URL=... (CloudFront on AWS or Floci)
 *   - Compose API on http://localhost:3000 if reachable
 *   - Otherwise Floci CloudFront DashboardUrl from .build/local-outputs.json
 *
 *   happy path : png, jpg, pdf  -> COMPLETED, output downloadable
 *   validation : not-really.pdf -> FAILED (validation), not retryable
 *   poison     : broken.pdf     -> FAILED after 3 attempts, message in DLQ
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SQSClient, GetQueueAttributesCommand } from "@aws-sdk/client-sqs";
import { makeSamples } from "./samples.js";
import { LOCAL, clientConfig } from "./local-config.js";

const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 120_000);
const OUTPUTS_PATH = path.join(import.meta.dirname, "../.build/local-outputs.json");
const CDK_OUTPUTS_PATH = path.join(import.meta.dirname, "../cdk-outputs.json");

interface LocalOutputs {
  DashboardUrl?: string;
  AlbDirectUrl?: string;
}

interface CdkOutputs {
  FppPlatform?: {
    DashboardUrl?: string;
    DlqUrl?: string;
  };
}

function readJson<T>(filePath: string): T | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

async function resolveTarget(): Promise<{ apiUrl: string; isLocal: boolean; albDirectUrl?: string; dlqUrl?: string }> {
  const cdkOutputs = readJson<CdkOutputs>(CDK_OUTPUTS_PATH);
  const localOutputs = readJson<LocalOutputs>(OUTPUTS_PATH);
  const cdkDlq = cdkOutputs?.FppPlatform?.DlqUrl?.replace("http://floci:4566", LOCAL.hostEndpoint);

  if (process.env.API_URL) {
    const isLocal = process.env.API_URL.includes("localhost") || process.env.API_URL.includes("127.0.0.1");
    return {
      apiUrl: process.env.API_URL,
      isLocal,
      ...(isLocal ? { albDirectUrl: LOCAL.albDirectUrl, dlqUrl: process.env.DLQ_URL ?? cdkDlq } : {}),
    };
  }
  try {
    const res = await fetch(`${LOCAL.apiUrl}/health`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) return { apiUrl: LOCAL.apiUrl, isLocal: true };
  } catch {
    // Compose API not running; fall back to Floci CloudFront (CDK or local:ecs).
  }
  if (cdkOutputs?.FppPlatform?.DashboardUrl) {
    return {
      apiUrl: cdkOutputs.FppPlatform.DashboardUrl,
      isLocal: true,
      albDirectUrl: LOCAL.albDirectUrl,
      dlqUrl: cdkDlq,
    };
  }
  if (localOutputs?.DashboardUrl) {
    return {
      apiUrl: localOutputs.DashboardUrl,
      isLocal: true,
      albDirectUrl: localOutputs.AlbDirectUrl ?? LOCAL.albDirectUrl,
    };
  }
  return { apiUrl: LOCAL.apiUrl, isLocal: true };
}

const target = await resolveTarget();
const API = target.apiUrl;
console.log(`Testing stack at ${API}`);

interface Job { jobId: string; status: string; attempts: number; error?: string; failureStage?: string; result?: unknown }

async function api<T>(reqPath: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${reqPath}`, { ...init, headers: { "Content-Type": "application/json" } });
  const body = await res.json();
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${reqPath} -> ${res.status} ${JSON.stringify(body)}`);
  return body as T;
}

async function upload(name: string, body: Buffer, contentType: string): Promise<string> {
  const { job, upload } = await api<{ job: Job; upload: { url: string; headers: Record<string, string> } }>("/api/uploads", {
    method: "POST",
    body: JSON.stringify({ fileName: name, contentType, sizeBytes: body.length }),
  });
  const put = await fetch(upload.url, { method: "PUT", headers: upload.headers, body: new Uint8Array(body) });
  if (!put.ok) throw new Error(`S3 PUT failed for ${name}: ${put.status} ${await put.text()}`);
  return job.jobId;
}

async function waitFor(jobId: string, done: (j: Job) => boolean): Promise<Job> {
  const start = Date.now();
  while (Date.now() - start < TIMEOUT_MS) {
    const { job } = await api<{ job: Job }>(`/api/jobs/${jobId}`);
    if (done(job)) return job;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

const results: string[] = [];
const check = (ok: boolean, label: string) => {
  results.push(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) process.exitCode = 1;
};

if (API.includes("cloudfront.localhost") || API.includes("cloudfront.net")) {
  const webRes = await fetch(`${API}/`);
  const html = await webRes.text();
  check(webRes.ok && html.includes("<div id=\"root\">"), "CloudFront serves web dashboard from S3 (OAC)");
} else if (!target.isLocal) {
  const healthRes = await fetch(`${API}/health`);
  check(healthRes.ok, `ALB health endpoint responds (${healthRes.status})`);
}
if (target.albDirectUrl && API.includes("cloudfront.localhost")) {
  const albRes = await fetch(`${target.albDirectUrl}/api/jobs`);
  check(albRes.status === 403, `ALB refuses direct access without X-Origin-Verify (${albRes.status})`);
}

const samples = await makeSamples();

// Happy path
for (const name of ["photo.png", "photo.jpg", "report.pdf"]) {
  const s = samples[name]!;
  const id = await upload(name, s.body, s.contentType);
  const job = await waitFor(id, (j) => j.status === "COMPLETED" || j.status === "FAILED");
  check(job.status === "COMPLETED", `${name} completed (job ${id})`);
  if (job.status === "COMPLETED") {
    const { url } = await api<{ url: string }>(`/api/jobs/${id}/download`);
    const res = await fetch(url);
    check(res.ok && (await res.arrayBuffer()).byteLength > 0, `${name} output downloads`);
  }
}

// Validation failure
{
  const s = samples["not-really.pdf"]!;
  const id = await upload("not-really.pdf", s.body, s.contentType);
  const job = await waitFor(id, (j) => j.status === "FAILED");
  check(job.failureStage === "validation", `not-really.pdf rejected at validation: "${job.error}"`);
}

// Poison message -> DLQ
{
  const s = samples["broken.pdf"]!;
  const id = await upload("broken.pdf", s.body, s.contentType);
  const job = await waitFor(id, (j) => j.status === "FAILED");
  check(job.attempts === LOCAL.maxReceives, `broken.pdf failed after ${job.attempts} attempts (job ${id})`);

  if (target.isLocal) {
    const sqs = new SQSClient(clientConfig);
    const dlqUrl = target.dlqUrl ?? `${LOCAL.hostEndpoint}/${LOCAL.account}/${LOCAL.dlq}`;
    let inDlq = 0;
    for (let i = 0; i < 15 && inDlq === 0; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const out = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ["ApproximateNumberOfMessages"] }));
      inDlq = Number(out.Attributes?.ApproximateNumberOfMessages ?? 0);
    }
    check(inDlq > 0, `DLQ holds ${inDlq} message(s)`);
  } else {
    results.push("INFO  check the DLQ alarm in CloudWatch for the AWS run");
  }
}

console.log(`\n${results.join("\n")}\n`);
