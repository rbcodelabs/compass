#!/usr/bin/env bash
# Download the static podman-remote client (the app container talks to the sandbox Podman API with it). Pinned to the host's Podman version.
set -euo pipefail
cd "$(dirname "$0")"
VER="${PODMAN_REMOTE_VERSION:-$(podman --version | awk '{print $3}')}"
[ -x ./podman ] && [ "$(./podman --version 2>/dev/null | awk '{print $3}')" = "$VER" ] && { echo "podman-remote $VER already present"; exit 0; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/pr.tgz" "https://github.com/containers/podman/releases/download/v${VER}/podman-remote-static-linux_amd64.tar.gz"
tar -xzf "$tmp/pr.tgz" -C "$tmp"
install -m 0755 "$tmp"/bin/podman-remote-static-linux_amd64 ./podman
echo "podman-remote $VER ready"
