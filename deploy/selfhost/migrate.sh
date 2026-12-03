#!/usr/bin/env bash
# Apply pending registered migrations through the app's admin route (the supported path).
# Usage: ./migrate.sh status|apply     Reads MIGRATION_SECRET from .env; the secret is never printed.
set -euo pipefail
cd "$(dirname "$0")"
secret="$(grep -E '^MIGRATION_SECRET=' .env | cut -d= -f2-)"
[ -n "$secret" ] || { echo "MIGRATION_SECRET missing in .env" >&2; exit 1; }
case "${1:-}" in
  status) curl -fsS -H @- http://127.0.0.1:3000/api/admin/migrate <<<"x-migration-secret: $secret" ;;
  apply)  curl -fsS -X POST -H @- -H 'content-type: application/json' -d '{}' http://127.0.0.1:3000/api/admin/migrate <<<"x-migration-secret: $secret" ;;
  *) echo "usage: $0 status|apply" >&2; exit 2 ;;
esac
echo
