# Build context is the repository root:
#   docker build -f services/worker/Dockerfile -t fpp-worker .
FROM node:22-slim AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY services/api/package.json services/api/
COPY services/worker/package.json services/worker/
COPY services/ingest-lambda/package.json services/ingest-lambda/
COPY apps/web/package.json apps/web/
COPY infra/cdk/package.json infra/cdk/
RUN npm ci --workspace services/worker --workspace packages/shared --include-workspace-root --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY services/worker services/worker
RUN npm run build --workspace services/worker
# sharp has native binaries, so it is NOT bundled. Install just sharp, at the
# version the worker declares, for this image's platform.
RUN mkdir /deps && cd /deps \
 && node -e "const p=require('/repo/services/worker/package.json');require('fs').writeFileSync('package.json',JSON.stringify({name:'deps',private:true,dependencies:{sharp:p.dependencies.sharp}}))" \
 && npm install --omit=dev --no-audit --no-fund

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /deps/node_modules ./node_modules
COPY --from=build /repo/services/worker/dist ./
USER node
# No EXPOSE: the worker has no inbound traffic, it only polls SQS.
CMD ["node", "--enable-source-maps", "index.cjs"]
