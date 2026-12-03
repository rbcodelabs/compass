#!/usr/bin/env bash
# Nightly logical backup. Install: see README "Backups". Keeps 14 days. No secrets in this file.
set -euo pipefail
dir="${BACKUP_DIR:-/srv/compass/backups}"; mkdir -p "$dir"
cd "$(dirname "$0")"
docker compose exec -T db pg_dump -U compass -d compass -Fc > "$dir/compass-$(date +%F).dump"
find "$dir" -name 'compass-*.dump' -mtime +14 -delete
