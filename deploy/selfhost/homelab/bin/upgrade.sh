#!/usr/bin/env bash
# Upgrade the app either from the local source tree in $COMPASS_HOME/src or from a pre-built GHCR image:
#   upgrade.sh <git-sha-or-label>
#   upgrade.sh --image <image-ref> [--no-migrate]
# Steps: disk check -> database backup -> build or pull app image + sandbox-client layer -> warm up the image (while the old app still runs) ->
# tag (previous := current, current := new) -> restart -> wait for health -> migrations (skipped when --no-migrate) -> health check -> prune old images/dangling layers -> report.
# Health: 3 minutes once the container is running; time spent in podman's one-time image preparation (container "Created") is waited out
# separately (up to 15 min) and does not count. A failed unit, a running-but-unhealthy app or a stuck preparation rolls back by itself.
# Sync src first (local build mode): git archive <ref> | ssh <user>@<host> 'cd ~/compass-lan-test/src && tar -x --overwrite -f -'
set -euo pipefail
COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"; REPO=localhost/compass-lan-test
IMAGE_REF=""; NO_MIGRATE=0; SHA=""
while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE_REF="${2:?usage: $0 --image <image-ref> [--no-migrate]}"; shift 2 ;;
    --no-migrate) NO_MIGRATE=1; shift ;;
    *) SHA="$1"; shift ;;
  esac
done
[ -n "$IMAGE_REF" ] || [ -n "$SHA" ] || { echo "usage: $0 <git-sha> | --image <image-ref> [--no-migrate]" >&2; exit 1; }
MIN_FREE_GB="${MIN_FREE_GB:-8}"; WARN_FREE_GB="${WARN_FREE_GB:-15}"
free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
if [ "$free_gb" -lt "$MIN_FREE_GB" ]; then
  echo "need >= ${MIN_FREE_GB}G free to build, have ${free_gb}G" >&2
  echo "reclaim space first: remove superseded $REPO:<sha> tags (keep :current and :previous), run 'podman image prune -f', and review old $COMPASS_HOME/src.pre-* or $COMPASS_HOME/backups (never 'podman system prune -a')" >&2
  exit 1
fi
if [ "$free_gb" -lt "$WARN_FREE_GB" ]; then
  echo "WARN: disk free ${free_gb}G (<${WARN_FREE_GB}G recommended; upgrade gate ${MIN_FREE_GB}G, golden gate 6G) — check superseded $REPO:<sha> tags, 'podman image prune -f', old src.pre-*, and $COMPASS_HOME/backups" >&2
fi
SANDBOX_CLIENT_DIR="$COMPASS_HOME/sandbox-client"
[ -f "$SANDBOX_CLIENT_DIR/Containerfile" ] || SANDBOX_CLIENT_DIR="$COMPASS_HOME/src/deploy/selfhost/homelab/sandbox-client"
[ -f "$SANDBOX_CLIENT_DIR/Containerfile" ] || { echo "sandbox-client Containerfile not found (run bin/install.sh first)" >&2; exit 1; }
"$COMPASS_HOME/bin/backup-db.sh"
if [ -n "$IMAGE_REF" ]; then
  echo "== pull $IMAGE_REF"
  podman pull "$IMAGE_REF"
  [ -n "$SHA" ] || SHA="$(podman image inspect "$IMAGE_REF" --format '{{index .Labels "compass.git-sha"}}' 2>/dev/null || true)"
  [ -n "$SHA" ] || SHA="$(podman image inspect "$IMAGE_REF" --format '{{index .Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)"
  [ -n "$SHA" ] || SHA="$(podman image inspect "$IMAGE_REF" --format '{{.Id}}')"
  TAG="${SHA:0:12}"
  DIGEST="$(podman image inspect "$IMAGE_REF" --format '{{range .RepoDigests}}{{.}}{{"\n"}}{{end}}' 2>/dev/null | grep -m1 '@sha256:' || true)"
  MIG_HASH="$(podman image inspect "$IMAGE_REF" --format '{{index .Labels "compass.migrations-sha256"}}' 2>/dev/null || true)"
  REQ_KEYS="$(podman image inspect "$IMAGE_REF" --format '{{index .Labels "compass.required-env-keys"}}' 2>/dev/null || true)"
  echo "== layer sandbox-client -> $REPO:$TAG"
  ( cd "$SANDBOX_CLIENT_DIR" && ./fetch-podman-remote.sh && podman build -f Containerfile --build-arg "BASE=$IMAGE_REF" \
      --label "compass.git-sha=$SHA" \
      --label "compass.image-digest=${DIGEST:-$IMAGE_REF}" \
      --label "compass.migrations-sha256=$MIG_HASH" \
      --label "compass.required-env-keys=$REQ_KEYS" \
      --label purpose=compass-lan-test --label compass.layer=podman-remote -t "$REPO:$TAG" . )
else
  TAG="${SHA:0:12}"
  echo "== build $REPO:$TAG"
  ( cd "$COMPASS_HOME/src" && podman build -f deploy/selfhost/Dockerfile --label "compass.git-sha=$SHA" --label purpose=compass-lan-test -t "$REPO:$TAG-app" . )
  ( cd "$SANDBOX_CLIENT_DIR" && ./fetch-podman-remote.sh && podman build -f Containerfile --build-arg "BASE=$REPO:$TAG-app" --label "compass.git-sha=$SHA" --label purpose=compass-lan-test --label compass.layer=podman-remote -t "$REPO:$TAG" . )
  # Drop only the intermediate tag (a one-argument `podman untag` would remove every tag of the image).
  podman untag "$REPO:$TAG-app" "$REPO:$TAG-app" || true
fi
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
if [ "$NO_MIGRATE" -eq 1 ]; then
  echo "skipping migrate apply (--no-migrate)"
else
  out=$("$COMPASS_HOME/bin/migrate.sh" apply) || { echo "migrate apply failed; the previous image is NOT restored automatically (migrations are forward-only): inspect, then bin/rollback.sh / restore-db.sh if needed" >&2; exit 1; }; echo "${out:0:600}"
fi
# Run health report without aborting before image pruning (wait-healthy.sh above already verified the new build is up,
# and a non-fatal health check failure must never roll back a running healthy build or skip disk cleanup).
health_rc=0
"$COMPASS_HOME/bin/health.sh" || health_rc=$?
# Prune superseded $REPO:<sha> images and dangling build layers (never -a, never volumes/backups).
# Preserves :current, :previous (rollback pin), any image referenced by a container, and all non-Compass images.
if [ "${SKIP_PRUNE:-0}" != "1" ]; then
  echo "== prune old $REPO images and dangling build cache"
  cur_id=$(podman image inspect "$REPO:current" --format '{{.Id}}' 2>/dev/null || true); cur_id="${cur_id#sha256:}"
  prev_id=$(podman image inspect "$REPO:previous" --format '{{.Id}}' 2>/dev/null || true); prev_id="${prev_id#sha256:}"
  while IFS=' ' read -r ref iid; do
    [ -n "${ref:-}" ] || continue
    iid="${iid#sha256:}"
    case "$ref" in "$REPO:current"|"$REPO:previous"|*":<none>") continue ;; esac
    [ -n "$cur_id" ] && [ "$iid" = "$cur_id" ] && continue
    [ -n "$prev_id" ] && [ "$iid" = "$prev_id" ] && continue
    podman rmi "$ref" >/dev/null 2>&1 || true
  done < <(podman images --no-trunc --format '{{.Repository}}:{{.Tag}} {{.ID}}' "$REPO" 2>/dev/null || true)
  podman image prune -f >/dev/null 2>&1 || true
  free_after=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
  echo "== prune done (disk free: ${free_after}G)"
fi
echo "upgraded to $SHA. Roll back with bin/rollback.sh. If agents are enabled and the status reports the golden image stale: bin/rebuild-golden.sh"
exit "$health_rc"
