#!/usr/bin/env bash
# Keep the rollback image alive. The host's daily janitor prunes images older than 72 h that no container references; a created (never started)
# container on localhost/compass-lan-test:previous references it, so `podman image prune` skips it. Only this stack's own container is touched.
# Called by upgrade.sh and rollback.sh; safe to run any time.
set -euo pipefail
REPO=localhost/compass-lan-test; PIN=compass-lan-test-previous-pin
podman image exists "$REPO:previous" || { echo "no previous image yet; nothing to pin"; exit 0; }
want=$(podman image inspect "$REPO:previous" --format '{{.Id}}')
have=$(podman container inspect "$PIN" --format '{{.Image}}' 2>/dev/null || true)
[ "$have" = "$want" ] && { echo "pin ok: $PIN -> ${want:0:12}"; exit 0; }
podman container exists "$PIN" && podman rm "$PIN" >/dev/null
podman create --name "$PIN" --label purpose=compass-lan-test-pin --entrypoint '["true"]' "$REPO:previous" >/dev/null
echo "pinned: $PIN -> ${want:0:12} ($(podman image inspect "$REPO:previous" --format '{{index .Labels "compass.git-sha"}}' | cut -c1-12))"
