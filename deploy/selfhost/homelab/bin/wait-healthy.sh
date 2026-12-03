#!/usr/bin/env bash
# Wait for the app after a (re)start. Used by upgrade.sh; safe to run any time.
#   wait-healthy.sh            exit 0 healthy | 1 running but unhealthy | 2 unit/container failed | 3 image preparation never finished
# Two clocks, so a slow first start is not mistaken for a broken app:
#   PREPARING (container absent/created/configured/initialized while the unit is still starting): podman is remapping the image for
#     `UserNS=keep-id`, which can take minutes on a loaded host. It does NOT count against the health budget, only against PREP_TIMEOUT
#     (default 900 s, the unit's TimeoutStartSec).
#   HEALTH (anything else, e.g. running, or exited/crash-looping): HEALTH_TIMEOUT (default 180 s) from the first such poll, never reset.
# A failed unit ends the wait at once. Budgets are poll counts (seconds / POLL), so tests can run with POLL=1 and a no-op sleep.
set -uo pipefail
APP=compass-lan-test-app; UNIT=compass-lan-test-app; URL="${HEALTH_URL:-http://127.0.0.1:3180}/api/health"
POLL="${POLL:-2}"; HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-180}"; PREP_TIMEOUT="${PREP_TIMEOUT:-900}"
max_health=$((HEALTH_TIMEOUT / POLL)); max_prep=$((PREP_TIMEOUT / POLL)); health_polls=0; prep_polls=0
while :; do
  if curl -fsS -m 5 -o /dev/null "$URL"; then
    [ "$prep_polls" -gt 0 ] && echo "healthy after $((prep_polls * POLL))s of image preparation and $((health_polls * POLL))s of health wait"
    exit 0
  fi
  unit=$(systemctl --user show -p ActiveState --value "$UNIT" 2>/dev/null || echo unknown)
  cstate=$(podman inspect "$APP" --format '{{.State.Status}}' 2>/dev/null || echo absent)
  if [ "$unit" = failed ]; then echo "unit $UNIT failed (container: $cstate)" >&2; exit 2; fi
  case "$cstate" in
    absent|created|configured|initialized)
      if [ "$unit" = activating ] || [ "$unit" = active ] || [ "$unit" = reloading ]; then
        prep_polls=$((prep_polls + 1))
        if [ "$prep_polls" -gt "$max_prep" ]; then echo "image still not prepared after ${PREP_TIMEOUT}s (container: $cstate, unit: $unit)" >&2; exit 3; fi
        [ $((prep_polls % 15)) -eq 1 ] && echo "preparing: container is '$cstate' (podman is preparing the image for the app user; this is expected on first start, waited $((prep_polls * POLL))s of ${PREP_TIMEOUT}s)"
        sleep "$POLL"; continue
      fi ;;
  esac
  health_polls=$((health_polls + 1))
  if [ "$health_polls" -gt "$max_health" ]; then echo "not healthy within ${HEALTH_TIMEOUT}s (container: $cstate, unit: $unit)" >&2; exit 1; fi
  sleep "$POLL"
done
