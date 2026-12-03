# syntax=docker/dockerfile:1
# Self-hosted Compass image (Phase 1). Build context is the repository root:
#   docker compose -f deploy/selfhost/compose.yaml build
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH NEXT_TELEMETRY_DISABLED=1
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
# COMPASS_ENV is intentionally unset at build time (see docs/maintenance/environment-resolution.md);
# it is supplied at runtime from the env file. No secrets are needed to build.
# The type-check pass exceeds Node's default ~2 GB heap; the repo's own gates use 4 GB.
RUN NODE_OPTIONS=--max-old-space-size=4096 pnpm build

FROM build AS runtime
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
EXPOSE 3000
USER node
CMD ["pnpm", "start"]
