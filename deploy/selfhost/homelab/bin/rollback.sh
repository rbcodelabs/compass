#!/usr/bin/env bash
# Swap the app back to the previous pinned image (tags: current <-> previous). Database changes are NOT reverted: migrations are forward-only;
# restore a backup (bin/restore-db.sh --replace) if the new version migrated the schema in a way the old one cannot read.
set -euo pipefail
COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"; REPO=localhost/compass-lan-test
podman image exists "$REPO:previous" || { echo "no previous image to roll back to" >&2; exit 1; }
cur=$(podman image inspect "$REPO:current" --format '{{.Id}}' 2>/dev/null || true); prev=$(podman image inspect "$REPO:previous" --format '{{.Id}}')
podman tag "$REPO:previous" "$REPO:rollback-tmp"
[ -n "$cur" ] && podman tag "$REPO:current" "$REPO:previous"
podman tag "$REPO:rollback-tmp" "$REPO:current"
# `podman untag IMAGE` with ONE argument removes every tag of the image; name the single tag to drop.
podman untag "$REPO:current" "$REPO:rollback-tmp"
echo "current -> $(podman image inspect "$REPO:current" --format '{{index .Labels "compass.git-sha"}}'); previous -> $(podman image inspect "$REPO:previous" --format '{{index .Labels "compass.git-sha"}}')"
"$COMPASS_HOME/bin/pin-previous.sh"
systemctl --user restart compass-lan-test-app
"$COMPASS_HOME/bin/health.sh"
