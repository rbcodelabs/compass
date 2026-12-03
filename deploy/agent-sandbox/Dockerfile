# Base image for the docker sandbox provider (AGENT_SANDBOX_PROVIDER=docker; lib/sandbox-provider-docker.ts).
#
#   docker build -t compass-agent-base:latest deploy/agent-sandbox
#   POST /api/admin/rebuild-agent-snapshot        # builds the golden image from this base: npm install, Chromium, smoke checks
#
# It reproduces what the rest of Compass assumes about a sandbox: Node 24, bash/curl/git, an unprivileged `vercel-sandbox` user with
# passwordless sudo, and /vercel/sandbox as the working directory. Chromium's system libraries are added by the golden build itself.
FROM node:24-bookworm
RUN apt-get update \
 && apt-get install -y --no-install-recommends sudo curl git ca-certificates procps unzip \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --shell /bin/bash --uid 1100 vercel-sandbox \
 && echo 'vercel-sandbox ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/vercel-sandbox \
 && chmod 0440 /etc/sudoers.d/vercel-sandbox \
 && mkdir -p /vercel/sandbox \
 && chown vercel-sandbox:vercel-sandbox /vercel/sandbox
WORKDIR /vercel/sandbox
