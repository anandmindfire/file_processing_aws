#!/usr/bin/env bash
# Full AWS deployment, in order:
#   1. build the React app   2. foundation stack (ECR, budget)
#   3. push images           4. platform stack
# Usage: ALERT_EMAIL=you@example.com bash scripts/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."

: "${ALERT_EMAIL:?Set ALERT_EMAIL for the budget and alarm notifications}"
TAG="$(git rev-parse --short HEAD)"

npm run build --workspace apps/web

( cd infra/cdk && npx cdk deploy FppFoundation -c alertEmail="$ALERT_EMAIL" --require-approval never )

IMAGE_TAG="$TAG" bash scripts/push-images.sh

( cd infra/cdk && npx cdk deploy FppPlatform -c imageTag="$TAG" -c alertEmail="$ALERT_EMAIL" \
    --outputs-file ../../cdk-outputs.json --require-approval broadening )

echo
echo "Dashboard: $(node -p "require('./cdk-outputs.json').FppPlatform.DashboardUrl")"
echo "Confirm the SNS subscription email to receive alarms."
