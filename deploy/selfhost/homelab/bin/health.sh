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
sbx_exec=$(systemctl --user show -p ExecStart --value compass-sbx-podman 2>/dev/null || true)
if echo "$sbx_exec" | grep -q -- '--tmpdir'; then
  echo "ok    sandbox podman tmp_dir isolated"
else
  echo "WARN  compass-sbx-podman shares default libpod tmp_dir (re-run install.sh and restart compass-sbx-podman so stopped sandboxes survive reboot)"
fi
free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
if [ "$free_gb" -lt 3 ]; then
  echo "FAIL  disk free ${free_gb}G (<3G; upgrade gate 8G, golden gate 6G) — prune superseded localhost/compass-lan-test:<sha> tags + 'podman image prune -f'; check $COMPASS_HOME/backups and src.pre-*"
  rc=1
elif [ "$free_gb" -lt 8 ]; then
  echo "WARN  disk free ${free_gb}G (<8G upgrade gate; golden gate 6G) — prune superseded localhost/compass-lan-test:<sha> tags + 'podman image prune -f'; check $COMPASS_HOME/backups and src.pre-*"
else
  echo "ok    disk free ${free_gb}G"
fi
if [ -d "$COMPASS_HOME/backups" ]; then
  bcount=$(find "$COMPASS_HOME/backups" -maxdepth 1 -name 'compass-*.dump' 2>/dev/null | wc -l | tr -d ' ')
  bsize=$(du -sh "$COMPASS_HOME/backups" 2>/dev/null | awk '{print $1}')
  echo "backups: ${bcount} dumps (${bsize:-0}) in $COMPASS_HOME/backups (backup-db.sh keeps newest KEEP=${KEEP:-14})"
fi
echo "image: $(podman inspect compass-lan-test-app --format '{{.ImageName}} {{index .Config.Labels "compass.git-sha"}}' 2>/dev/null)"
exit $rc
