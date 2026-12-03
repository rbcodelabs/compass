#!/usr/bin/env bash
# Upgrade the app to the source tree in $COMPASS_HOME/src, identified by SHA (recorded as an image label and as the pinned tag).
#   upgrade.sh <git-sha-or-label>
# Steps: disk check -> database backup -> build image + sandbox-client layer -> warm up the image (while the old app still runs) ->
# tag (previous := current, current := new) -> restart -> wait for health -> apply pending migrations -> report.
# Health: 3 minutes once the container is running; time spent in podman's one-time image preparation (container "Created") is waited out
# separately (up to 15 min) and does not count. A failed unit, a running-but-unhealthy app or a stuck preparation rolls back by itself.
# Sync src first (from a workstation): git archive <ref> | ssh <user>@<host> 'cd ~/compass-lan-test/src && tar -x --overwrite -f -'
set -euo pipefail
COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"; REPO=localhost/compass-lan-test; SHA="${1:?usage: $0 <git-sha>}"; TAG="${SHA:0:12}"
free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9); [ "$free_gb" -ge 8 ] || { echo "need >= 8G free to build, have ${free_gb}G" >&2; exit 1; }
"$COMPASS_HOME/bin/backup-db.sh"
echo "== build $REPO:$TAG"
( cd "$COMPASS_HOME/src" && podman build -f deploy/selfhost/Dockerfile --label "compass.git-sha=$SHA" --label purpose=compass-lan-test -t "$REPO:$TAG-app" . )
( cd "$COMPASS_HOME/src/deploy/selfhost/homelab/sandbox-client" && ./fetch-podman-remote.sh && podman build -f Containerfile --build-arg "BASE=$REPO:$TAG-app" --label "compass.git-sha=$SHA" --label compass.layer=podman-remote -t "$REPO:$TAG" . )
# Drop only the intermediate tag (a one-argument `podman untag` would remove every tag of the image).
podman untag "$REPO:$TAG-app" "$REPO:$TAG-app" || true
# Warm-up: the first start of an image for `UserNS=keep-id` makes podman remap (chown-copy) it, which took ~4 min on a loaded host. Do that now,
# with the old app still serving, so the downtime below is only the restart. Best effort: if it fails, the restart just pays the cost as before.
WARM=compass-lan-test-warmup; podman rm -f "$WARM" >/dev/null 2>&1 || true; t0=$SECONDS
if podman create --name "$WARM" --userns=keep-id --entrypoint '["true"]' "$REPO:$TAG" >/dev/null; then echo "== warm-up done in $((SECONDS - t0))s"; else echo "warm-up failed (continuing; the restart will take longer)" >&2; fi
podman rm -f "$WARM" >/dev/null 2>&1 || true
if podman image exists "$REPO:current"; then podman tag "$REPO:current" "$REPO:previous"; fi
podman tag "$REPO:$TAG" "$REPO:current"
"$COMPASS_HOME/bin/pin-previous.sh"
echo "== restart"; systemctl --user restart compass-lan-test-app
# bin/ is copied from the repo by install.sh, so a host that has not re-run it yet lacks wait-healthy.sh: use the copy in the synced source tree.
WAIT="$COMPASS_HOME/bin/wait-healthy.sh"; [ -x "$WAIT" ] || WAIT="$COMPASS_HOME/src/deploy/selfhost/homelab/bin/wait-healthy.sh"
if ! bash "$WAIT"; then echo "new version not healthy: rolling back" >&2; "$COMPASS_HOME/bin/rollback.sh"; exit 1; fi
echo "== migrations"
# Capture instead of piping into `head`: a closed pipe would kill this script under pipefail before it finishes.
out=$("$COMPASS_HOME/bin/migrate.sh" status) || { echo "migrate status failed" >&2; "$COMPASS_HOME/bin/rollback.sh"; exit 1; }; echo "${out:0:600}"
out=$("$COMPASS_HOME/bin/migrate.sh" apply) || { echo "migrate apply failed; the previous image is NOT restored automatically (migrations are forward-only): inspect, then bin/rollback.sh / restore-db.sh if needed" >&2; exit 1; }; echo "${out:0:600}"
"$COMPASS_HOME/bin/health.sh"
echo "upgraded to $SHA. Roll back with bin/rollback.sh. If agents are enabled and the status reports the golden image stale: bin/rebuild-golden.sh"
