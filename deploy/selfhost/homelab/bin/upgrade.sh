#!/usr/bin/env bash
# Upgrade the app to the source tree in $COMPASS_HOME/src, identified by SHA (recorded as an image label and as the pinned tag).
#   upgrade.sh <git-sha-or-label>
# Steps: disk check -> database backup -> build image + sandbox-client layer -> tag (previous := current, current := new) ->
# restart -> health check -> apply pending migrations -> report. If the new version is not healthy within 3 minutes it rolls back by itself.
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
if podman image exists "$REPO:current"; then podman tag "$REPO:current" "$REPO:previous"; fi
podman tag "$REPO:$TAG" "$REPO:current"
"$COMPASS_HOME/bin/pin-previous.sh"
echo "== restart"; systemctl --user restart compass-lan-test-app
ok=0; for _ in $(seq 90); do curl -fsS -m 5 -o /dev/null http://127.0.0.1:3180/api/health && { ok=1; break; }; sleep 2; done
if [ "$ok" != 1 ]; then echo "new version not healthy: rolling back" >&2; "$COMPASS_HOME/bin/rollback.sh"; exit 1; fi
echo "== migrations"
# Capture instead of piping into `head`: a closed pipe would kill this script under pipefail before it finishes.
out=$("$COMPASS_HOME/bin/migrate.sh" status) || { echo "migrate status failed" >&2; "$COMPASS_HOME/bin/rollback.sh"; exit 1; }; echo "${out:0:600}"
out=$("$COMPASS_HOME/bin/migrate.sh" apply) || { echo "migrate apply failed; the previous image is NOT restored automatically (migrations are forward-only): inspect, then bin/rollback.sh / restore-db.sh if needed" >&2; exit 1; }; echo "${out:0:600}"
"$COMPASS_HOME/bin/health.sh"
echo "upgraded to $SHA. Roll back with bin/rollback.sh. If agents are enabled and the status reports the golden image stale: bin/rebuild-golden.sh"
