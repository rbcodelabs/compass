#!/usr/bin/env bash
# ONE-TIME move from the hand-run containers (restart-app-sbx.sh era) to the Quadlet units with a named data volume.
#  1. dumps the database (backup-db.sh)            4. starts the new units from the same data
#  2. stops the old app + pg containers            5. verifies row counts match the old database
#  3. copies the pg data volume into compass-pgdata (cold copy)   6. keeps the old containers (renamed *-old, stopped) and old volume as a fallback
# Usage: cutover.sh <old-pg-volume-name> <app-image-tag e.g. 645-sbx>
set -euo pipefail
COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"; OLDVOL="${1:?old pg volume name}"; OLDTAG="${2:?existing app image tag}"; REPO=localhost/compass-lan-test
"$COMPASS_HOME/bin/backup-db.sh"
count() { podman exec "$1" psql -U compass -d compass -At -c "select (select count(*) from compass_prod.users)||','||(select count(*) from compass_prod.organizations)||','||(select count(*) from compass_prod.workspaces)||','||(select count(*) from compass_prod.agent_runs)"; }
BEFORE=$(count compass-lan-test-pg); echo "before: users,orgs,workspaces,runs = $BEFORE"
sha=$(podman image inspect "$REPO:$OLDTAG" --format '{{index .Labels "compass.git-sha"}}'); tag="${sha:0:12}"
podman tag "$REPO:$OLDTAG" "$REPO:$tag"; podman tag "$REPO:$OLDTAG" "$REPO:current"
echo "pinned image: $REPO:$tag (current)"
# The hand-started sandbox service was a transient unit (systemd-run); the installed persistent unit replaces it.
systemctl --user stop compass-sbx-podman.service 2>/dev/null || true
rm -f "/run/user/$(id -u)/systemd/transient/compass-sbx-podman.service"
# Rootless network teardown can print an error (and a non-zero exit) after the containers have stopped; verify instead of trusting the exit code.
podman stop compass-lan-test-app compass-lan-test-pg || true
if podman ps --format '{{.Names}}' | grep -Eq '^compass-lan-test-(app|pg)$'; then echo "old containers are still running; aborting before copying data" >&2; exit 1; fi
podman volume exists compass-pgdata || podman volume create compass-pgdata >/dev/null
podman volume export "$OLDVOL" | podman volume import compass-pgdata -
podman rename compass-lan-test-app compass-lan-test-app-old; podman rename compass-lan-test-pg compass-lan-test-pg-old
systemctl --user daemon-reload
systemctl --user enable compass-sbx-podman.service; systemctl --user start compass-sbx-podman.service compass-lan-test-pg.service
for _ in $(seq 30); do podman exec compass-lan-test-pg pg_isready -U compass -d compass >/dev/null 2>&1 && break; sleep 2; done
systemctl --user start compass-lan-test-app.service   # Quadlet units are started, not enabled: their [Install] section is applied by the generator
AFTER=$(count compass-lan-test-pg); echo "after:  users,orgs,workspaces,runs = $AFTER"
[ "$BEFORE" = "$AFTER" ] || { echo "ROW COUNTS DIFFER: old containers/volume are untouched; investigate before deleting anything" >&2; exit 1; }
systemctl --user enable --now compass-backup.timer
echo "cutover ok. Old (stopped) fallbacks: containers compass-lan-test-{app,pg}-old, volume $OLDVOL. Remove them yourself once you are satisfied."
