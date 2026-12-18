# Build context is the repository root:
#   docker build -f services/api/Dockerfile -t fpp-api .
FROM node:22-slim AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY services/api/package.json services/api/
COPY services/worker/package.json services/worker/
COPY services/ingest-lambda/package.json services/ingest-lambda/
COPY apps/web/package.json apps/web/
COPY infra/cdk/package.json infra/cdk/
RUN npm ci --workspace services/api --workspace packages/shared --workspace apps/web --include-workspace-root --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY services/api services/api
COPY apps/web apps/web
RUN npm run build --workspace services/api && npm run build --workspace apps/web

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
# The bundle is self-contained: no node_modules needed at runtime.
COPY --from=build /repo/services/api/dist ./
COPY --from=build /repo/apps/web/dist ./public
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "index.cjs"]
