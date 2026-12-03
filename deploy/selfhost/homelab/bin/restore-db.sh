#!/usr/bin/env bash
# Restore a dump made by backup-db.sh.
#   restore-db.sh --verify FILE   restore into a throwaway database (compass_restore_check), print table/row counts, drop it. Safe while running.
#   restore-db.sh --replace FILE  STOP the app, restore over the live database (pg_restore --clean --if-exists), start the app.
set -euo pipefail
COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"; PG="${PG_CONTAINER:-compass-lan-test-pg}"; APP_UNIT="${APP_UNIT:-compass-lan-test-app}"
mode="${1:-}"; file="${2:-}"
[ -f "$file" ] || { echo "usage: $0 --verify|--replace FILE.dump" >&2; exit 2; }
psql_c() { podman exec -i "$PG" psql -U compass -d "$1" -At -v ON_ERROR_STOP=1; }
case "$mode" in
  --verify)
    echo "DROP DATABASE IF EXISTS compass_restore_check;" | psql_c postgres >/dev/null
    echo "CREATE DATABASE compass_restore_check;" | psql_c postgres >/dev/null
    podman exec -i "$PG" pg_restore -U compass -d compass_restore_check --no-owner < "$file"
    echo "tables restored: $(echo "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')" | psql_c compass_restore_check)"
    echo "users=$(echo 'select count(*) from compass_prod.users' | psql_c compass_restore_check) organizations=$(echo 'select count(*) from compass_prod.organizations' | psql_c compass_restore_check) workspaces=$(echo 'select count(*) from compass_prod.workspaces' | psql_c compass_restore_check)"
    echo "DROP DATABASE compass_restore_check;" | psql_c postgres >/dev/null
    echo "verify ok (scratch database dropped)" ;;
  --replace)
    read -r -p "This REPLACES the live database with $file. Type 'replace' to continue: " ans; [ "$ans" = "replace" ] || { echo aborted; exit 1; }
    "$COMPASS_HOME/bin/backup-db.sh"
    systemctl --user stop "$APP_UNIT"
    podman exec -i "$PG" pg_restore -U compass -d compass --clean --if-exists --no-owner < "$file"
    systemctl --user start "$APP_UNIT"
    "$COMPASS_HOME/bin/health.sh" ;;
  *) echo "usage: $0 --verify|--replace FILE.dump" >&2; exit 2 ;;
esac
