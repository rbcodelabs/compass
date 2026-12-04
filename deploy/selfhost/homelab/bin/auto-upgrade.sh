#!/usr/bin/env bash
# Poll GHCR for a new green main image (default: ghcr.io/rbcodelabs/compass:main) and run
# bin/upgrade.sh --image <pinned-digest> --no-migrate when safe.
#
# Guardrails:
# - Single-flight flock so overlapping timer ticks never collide.
# - 8 GB free-disk preflight before pulling or upgrading.
# - Defers while any agent sandbox container is currently running.
# - Skips previously failed SHAs recorded in $COMPASS_HOME/state/last-failed-sha (remove file to retry).
# - PAUSES and notifies (does NOT auto-apply) if prisma/migrations changed since the running image
#   or if a new required env var is missing from the host env files.
# - Pins the pulled image by immutable @sha256:... digest before handing off to upgrade.sh.
# - Never rebuilds the agent golden image automatically.
set -euo pipefail

COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"
REPO="localhost/compass-lan-test"
STATE_DIR="$COMPASS_HOME/state"
mkdir -p "$STATE_DIR"

if [ -f "$COMPASS_HOME/auto-upgrade.env" ]; then
  # shellcheck disable=SC1091
  set -a; . "$COMPASS_HOME/auto-upgrade.env"; set +a
fi

IMAGE_REF="${COMPASS_AUTO_UPGRADE_IMAGE:-ghcr.io/rbcodelabs/compass:main}"
MIN_FREE_GB="${MIN_FREE_GB:-8}"
SBX_ROOT="${SBX_ROOT:-$COMPASS_HOME/sbx/root}"
SBX_RUNROOT="${SBX_RUNROOT:-/run/user/$(id -u)/compass-sbx}"
LOCK_FILE="$STATE_DIR/auto-upgrade.lock"
FAILED_FILE="$STATE_DIR/last-failed-sha"
DEPLOYED_FILE="$STATE_DIR/last-deployed-sha"
PAUSED_FILE="$STATE_DIR/paused-upgrade.txt"

notify_pause() {
  local reason="$1" candidate_sha="$2" pinned_ref="$3" detail="$4"
  {
    printf 'timestamp=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'reason=%s\n' "$reason"
    printf 'running_sha=%s\n' "${current_sha:-unknown}"
    printf 'candidate_sha=%s\n' "$candidate_sha"
    printf 'pinned_ref=%s\n' "$pinned_ref"
    printf 'detail=%s\n' "$detail"
    printf 'manual_command=%s/bin/upgrade.sh --image %s\n' "$COMPASS_HOME" "$pinned_ref"
  } > "$PAUSED_FILE"
  echo "PAUSED auto-upgrade ($reason): $detail" >&2
  echo "Recorded in $PAUSED_FILE. Review and run manually: $COMPASS_HOME/bin/upgrade.sh --image $pinned_ref" >&2
  if [ -n "${COMPASS_NOTIFY_CMD:-}" ]; then
    COMPASS_PAUSE_REASON="$reason" \
    COMPASS_CANDIDATE_SHA="$candidate_sha" \
    COMPASS_PINNED_REF="$pinned_ref" \
    COMPASS_PAUSE_DETAIL="$detail" \
      bash -c "$COMPASS_NOTIFY_CMD" || echo "WARN: COMPASS_NOTIFY_CMD failed" >&2
  fi
}

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "auto-upgrade already running; skipping"
  exit 0
fi

# 8 GB free-disk preflight before pulling or upgrading.
free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
if [ "$free_gb" -lt "$MIN_FREE_GB" ]; then
  echo "disk preflight failed: need >= ${MIN_FREE_GB}G free, have ${free_gb}G; skipping auto-upgrade" >&2
  exit 1
fi

# Defer if any agent sandbox container is currently running.
if [ -d "$SBX_ROOT" ]; then
  active_sbx="$(podman --root "$SBX_ROOT" --runroot "$SBX_RUNROOT" ps -q 2>/dev/null || true)"
  if [ -n "$active_sbx" ]; then
    echo "deferring auto-upgrade: agent sandbox container(s) in flight"
    exit 0
  fi
fi

current_sha="$(podman image inspect "$REPO:current" --format '{{index .Labels "compass.git-sha"}}' 2>/dev/null || true)"

# Pulling an unchanged tag checks the remote manifest digest and downloads 0 bytes.
echo "== polling $IMAGE_REF (running: ${current_sha:0:12})"
podman pull --quiet "$IMAGE_REF" >/dev/null

remote_sha="$(podman image inspect "$IMAGE_REF" --format '{{index .Labels "compass.git-sha"}}' 2>/dev/null || true)"
[ -n "$remote_sha" ] || remote_sha="$(podman image inspect "$IMAGE_REF" --format '{{index .Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)"
[ -n "$remote_sha" ] || remote_sha="$(podman image inspect "$IMAGE_REF" --format '{{.Id}}')"

if [ "$remote_sha" = "$current_sha" ]; then
  echo "up to date ($remote_sha)"
  exit 0
fi

if [ -f "$FAILED_FILE" ] && [ "$(cat "$FAILED_FILE")" = "$remote_sha" ]; then
  echo "skipping previously failed SHA $remote_sha (remove $FAILED_FILE to retry)"
  exit 0
fi

# Resolve immutable digest reference for pinning.
pinned_ref="$(podman image inspect "$IMAGE_REF" --format '{{range .RepoDigests}}{{.}}{{"\n"}}{{end}}' 2>/dev/null | grep -m1 '@sha256:' || true)"
[ -n "$pinned_ref" ] || pinned_ref="$IMAGE_REF"

# Guard 1: Pause (do not auto-apply) if prisma/migrations changed since the running image.
current_mig_hash="$(podman image inspect "$REPO:current" --format '{{index .Labels "compass.migrations-sha256"}}' 2>/dev/null || true)"
remote_mig_hash="$(podman image inspect "$IMAGE_REF" --format '{{index .Labels "compass.migrations-sha256"}}' 2>/dev/null || true)"
if [ -z "$remote_mig_hash" ] || [ -z "$current_mig_hash" ] || [ "$remote_mig_hash" != "$current_mig_hash" ]; then
  notify_pause "migrations_changed" "$remote_sha" "$pinned_ref" \
    "prisma/migrations fingerprint changed or unknown (running=${current_mig_hash:-unknown}, candidate=${remote_mig_hash:-unknown})"
  exit 0
fi

# Guard 2: Pause if a new required env var is missing from the host env files (reads key names only, never values).
remote_req_keys="$(podman image inspect "$IMAGE_REF" --format '{{index .Labels "compass.required-env-keys"}}' 2>/dev/null || true)"
if [ -n "$remote_req_keys" ]; then
  host_keys="$(
    for f in "$COMPASS_HOME/app.conf.env" "$COMPASS_HOME/app.env" "$COMPASS_HOME/secrets.env"; do
      [ -f "$f" ] || continue
      grep -E '^[A-Z][A-Z0-9_]*=' "$f" | cut -d= -f1 || true
    done | LC_ALL=C sort -u
  )"
  missing_keys=""
  IFS=',' read -r -a req_arr <<< "$remote_req_keys"
  for k in "${req_arr[@]}"; do
    [ -n "$k" ] || continue
    if ! printf '%s\n' "$host_keys" | grep -qx "$k"; then
      missing_keys="${missing_keys:+$missing_keys,}$k"
    fi
  done
  if [ -n "$missing_keys" ]; then
    notify_pause "new_required_env" "$remote_sha" "$pinned_ref" \
      "missing required env key(s) in host env files: $missing_keys"
    exit 0
  fi
fi

rm -f "$PAUSED_FILE"
echo "== upgrading to ${remote_sha:0:12} ($pinned_ref)"
if "$COMPASS_HOME/bin/upgrade.sh" --image "$pinned_ref" --no-migrate; then
  rm -f "$FAILED_FILE"
  printf '%s\n' "$remote_sha" > "$DEPLOYED_FILE"
  echo "auto-upgrade succeeded: $remote_sha ($pinned_ref)"
else
  rc=$?
  # If the candidate SHA is actually running and /api/health answers 200, do not falsely mark a healthy build
  # as failed in state/last-failed-sha (e.g. when a peripheral health check warns/fails after cutover).
  live_sha="$(podman inspect compass-lan-test-app --format '{{index .Config.Labels "compass.git-sha"}}' 2>/dev/null || true)"
  if [ "$live_sha" = "$remote_sha" ] && curl -fsS -m 10 "${HEALTH_URL:-http://127.0.0.1:3180}/api/health" >/dev/null 2>&1; then
    rm -f "$FAILED_FILE"
    printf '%s\n' "$remote_sha" > "$DEPLOYED_FILE"
    echo "WARN: upgrade.sh exited $rc after deploying $remote_sha, which is running and healthy; not recording $FAILED_FILE" >&2
    exit "$rc"
  fi
  printf '%s\n' "$remote_sha" > "$FAILED_FILE"
  echo "auto-upgrade failed for $remote_sha (recorded in $FAILED_FILE so this SHA will not retry-loop)" >&2
  exit "$rc"
fi
