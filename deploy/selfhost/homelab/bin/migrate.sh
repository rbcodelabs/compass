#!/usr/bin/env bash
# Registered migrations through the app's admin route. The secret is read from the running container and never printed.
#   migrate.sh status | apply
set -euo pipefail
S=$(podman exec compass-lan-test-app printenv MIGRATION_SECRET)
case "${1:-}" in
  status) curl -fsS -m 60 -H "x-migration-secret: $S" http://127.0.0.1:3180/api/admin/migrate ;;
  apply)  curl -fsS -m 600 -X POST -H "x-migration-secret: $S" -H 'content-type: application/json' -d '{}' http://127.0.0.1:3180/api/admin/migrate ;;
  *) echo "usage: $0 status|apply" >&2; exit 2 ;;
esac
