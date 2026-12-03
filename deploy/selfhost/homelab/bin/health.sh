#!/usr/bin/env bash
# One-shot health report. Exit 0 only if everything required is healthy. Prints no secrets.
COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"; URL="${HEALTH_URL:-http://127.0.0.1:3180}"; rc=0
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then echo "ok    $name"; else echo "FAIL  $name"; rc=1; fi; }
check "unit compass-lan-test-pg active"  systemctl --user is-active --quiet compass-lan-test-pg
check "unit compass-lan-test-app active" systemctl --user is-active --quiet compass-lan-test-app
check "unit compass-sbx-podman active"   systemctl --user is-active --quiet compass-sbx-podman
check "postgres accepts connections"     podman exec compass-lan-test-pg pg_isready -U compass -d compass
check "app /api/health"                  curl -fsS -m 10 "$URL/api/health"
check "login page"                       curl -fsS -m 10 -o /dev/null "$URL/login"
check "sandbox API answers"              podman exec compass-lan-test-app podman ps -a
free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9); if [ "$free_gb" -ge 3 ]; then echo "ok    disk free ${free_gb}G"; else echo "FAIL  disk free ${free_gb}G (<3G)"; rc=1; fi
echo "image: $(podman inspect compass-lan-test-app --format '{{.ImageName}} {{index .Config.Labels "compass.git-sha"}}' 2>/dev/null)"
exit $rc
