# Base image for the docker sandbox provider (AGENT_SANDBOX_PROVIDER=docker; lib/sandbox-provider-docker.ts).
#
#   docker build -t compass-agent-base:latest deploy/agent-sandbox
#   docker build --build-arg INSTALL_AGY=1 -t compass-agent-base:latest deploy/agent-sandbox   # includes Gemini Antigravity CLI (agy)
#   POST /api/admin/rebuild-agent-snapshot        # builds the golden image from this base: npm install, Chromium, smoke checks
#
# It reproduces what the rest of Compass assumes about a sandbox: Node 24, bash/curl/git, an unprivileged `vercel-sandbox` user with
# passwordless sudo, and /vercel/sandbox as the working directory. Chromium's system libraries are added by the golden build itself.
# Credentials are NEVER baked into this image.
FROM node:24-bookworm
ARG INSTALL_AGY=0
ARG AGY_VERSION=1.5.14
ARG AGY_DOWNLOAD_URL=""
RUN apt-get update \
 && apt-get install -y --no-install-recommends sudo curl git ca-certificates procps unzip \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --shell /bin/bash --uid 1100 vercel-sandbox \
 && echo 'vercel-sandbox ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/vercel-sandbox \
 && chmod 0440 /etc/sudoers.d/vercel-sandbox \
 && mkdir -p /vercel/sandbox \
 && chown vercel-sandbox:vercel-sandbox /vercel/sandbox
# Optional Gemini Antigravity CLI (agy) layer for homelab ACP runs (INSTALL_AGY=1).
# Links only standard glibc (GLIBC_2.26 max; bookworm ships 2.36), so no extra apt libs are required.
RUN if [ "$INSTALL_AGY" = "1" ]; then \
      set -eu; \
      if [ -n "$AGY_DOWNLOAD_URL" ]; then \
        curl -fsSL "$AGY_DOWNLOAD_URL" -o /usr/local/bin/agy; \
      else \
        HOME=/tmp/agy-install curl -fsSL https://antigravity.google/install.sh | AGY_VERSION="$AGY_VERSION" HOME=/tmp/agy-install sh; \
        cp /tmp/agy-install/.local/bin/agy /usr/local/bin/agy; \
        rm -rf /tmp/agy-install; \
      fi; \
      chmod 0755 /usr/local/bin/agy; \
      got="$(/usr/local/bin/agy --version | tr -d '[:space:]')"; \
      echo "installed agy version=$got (pinned=$AGY_VERSION)"; \
      [ "$got" = "$AGY_VERSION" ] || { echo "agy version mismatch: got $got expected $AGY_VERSION" >&2; exit 1; }; \
    fi
WORKDIR /vercel/sandbox
