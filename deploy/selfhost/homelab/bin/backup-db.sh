#!/usr/bin/env bash
# Logical backup of the Compass database: pg_dump -Fc into $COMPASS_HOME/backups (dir 700, files 600), keep the newest $KEEP (default 14).
# Runs daily from compass-backup.timer. Restore with bin/restore-db.sh.
set -euo pipefail
umask 077
COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"; KEEP="${KEEP:-14}"; PG="${PG_CONTAINER:-compass-lan-test-pg}"
DIR="$COMPASS_HOME/backups"; mkdir -p "$DIR"; chmod 700 "$DIR"
OUT="$DIR/compass-$(date -u +%Y%m%dT%H%M%SZ).dump"
podman exec "$PG" pg_dump -U compass -d compass -Fc > "$OUT.tmp"
# A dump that cannot be listed is not a backup.
podman exec -i "$PG" pg_restore --list < "$OUT.tmp" > /dev/null
mv "$OUT.tmp" "$OUT"; chmod 600 "$OUT"
echo "backup ok: $OUT ($(stat -c %s "$OUT") bytes)"
ls -1t "$DIR"/compass-*.dump | tail -n +$((KEEP + 1)) | xargs -r rm -f --
