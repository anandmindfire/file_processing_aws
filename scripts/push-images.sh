#!/usr/bin/env bash
# Build both images for Fargate (linux/amd64) and push them to ECR,
# tagged with the current Git commit SHA. Requires FppFoundation deployed.
set -euo pipefail
cd "$(dirname "$0")/.."

PREFIX="${PREFIX:-fpp}"
TAG="${IMAGE_TAG:-$(git rev-parse --short HEAD)}"
REGION="${AWS_REGION:-$(aws configure get region)}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
REGISTRY="${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com"

if [[ -n "$(git status --porcelain)" ]]; then
  echo "warning: uncommitted changes; tag ${TAG} will not exactly match the code in the image" >&2
fi

aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY"

for svc in api worker; do
  repo="${PREFIX}-${svc}"
  if aws ecr describe-images --repository-name "$repo" --image-ids imageTag="$TAG" --region "$REGION" >/dev/null 2>&1; then
    echo "${repo}:${TAG} already in ECR (tags are immutable), skipping"
    continue
  fi
  docker build --platform linux/amd64 -f "services/${svc}/Dockerfile" -t "${REGISTRY}/${repo}:${TAG}" .
  docker push "${REGISTRY}/${repo}:${TAG}"
done

echo "$TAG"
