#!/usr/bin/env bash
# Show every log line for one job, from the API, the Lambda and the worker,
# in time order.
#   bash scripts/trace-job.sh <jobId>          # AWS (CloudWatch Logs Insights)
#   bash scripts/trace-job.sh <jobId> --local  # Docker Compose + Floci
set -euo pipefail
cd "$(dirname "$0")/.."
JOB_ID="${1:?usage: trace-job.sh <jobId> [--local]}"

if [[ "${2:-}" == "--local" ]]; then
  echo "── api + worker (docker compose) ──"
  docker compose -f infra/local/docker-compose.yml logs --no-color --no-log-prefix api worker 2>/dev/null | grep "\"jobId\":\"${JOB_ID}\"" || true
  echo "── Floci CloudWatch Logs (ECS api/worker + ingest lambda) ──"
  JOB_ID="$JOB_ID" npx tsx -e '
    import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
    (async () => {
      const c = new CloudWatchLogsClient({ region: "us-east-1", endpoint: process.env.AWS_ENDPOINT_URL ?? "http://localhost:4566", credentials: { accessKeyId: "test", secretAccessKey: "test" } });
      for (const logGroupName of ["/ecs/fpp-local-api", "/ecs/fpp-local-worker", "/aws/lambda/fpp-local-ingest"]) {
        try {
          const res = await c.send(new FilterLogEventsCommand({ logGroupName, filterPattern: `"${process.env.JOB_ID}"` }));
          for (const e of res.events ?? []) console.log(`[${logGroupName}] ${e.message}`);
        } catch {}
      }
    })();
  ' || true
  exit 0
fi

GROUPS="$(node -p "require('./cdk-outputs.json').FppPlatform.LogGroups")"
IFS=',' read -r -a GROUP_ARRAY <<< "$GROUPS"
QUERY="fields @timestamp, service, level, msg, receiveCount, status, err.message
| filter jobId = '${JOB_ID}'
| sort @timestamp asc
| limit 200"

QUERY_ID="$(aws logs start-query --log-group-names "${GROUP_ARRAY[@]}" \
  --start-time "$(( $(date +%s) - 86400 ))" --end-time "$(date +%s)" \
  --query-string "$QUERY" --query queryId --output text)"

for _ in $(seq 1 30); do
  STATUS="$(aws logs get-query-results --query-id "$QUERY_ID" --query status --output text)"
  [[ "$STATUS" == "Complete" ]] && break
  sleep 1
done
aws logs get-query-results --query-id "$QUERY_ID" --output json \
  | node -e 'const r=JSON.parse(require("fs").readFileSync(0));for(const row of r.results){const o=Object.fromEntries(row.map(f=>[f.field,f.value]));delete o["@ptr"];console.log(JSON.stringify(o))}'
