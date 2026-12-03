#!/usr/bin/env bash
# Rebuild the agent golden image (docker provider). Needs >= 6G free: the build commits a ~3G image into the isolated sandbox store.
#   rebuild-golden.sh status | rebuild
set -euo pipefail
S=$(podman exec compass-lan-test-app printenv MIGRATION_SECRET); U=http://127.0.0.1:3180/api/admin/rebuild-agent-snapshot
case "${1:-}" in
  status) curl -fsS -m 30 -H "x-migration-secret: $S" "$U"; echo ;;
  rebuild) free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9); [ "$free_gb" -ge 6 ] || { echo "need >= 6G free, have ${free_gb}G" >&2; exit 1; }
           out=$(curl -sS -m 3000 -X POST -H "x-migration-secret: $S" "$U") || true; echo "${out:0:3000}" ;;
  *) echo "usage: $0 status|rebuild" >&2; exit 2 ;;
esac
