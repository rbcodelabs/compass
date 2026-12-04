#!/usr/bin/env bash
# Rebuild the agent golden images (docker provider): STANDARD and layered DEVELOPER (?class=developer).
# Needs >= 6G free: each build commits a ~3-4G image into the isolated sandbox store.
#   rebuild-golden.sh status [standard|developer|all]
#   rebuild-golden.sh rebuild [standard|developer|all]   (default: all -> standard then developer)
set -euo pipefail
S=$(podman exec compass-lan-test-app printenv MIGRATION_SECRET)
U=http://127.0.0.1:3180/api/admin/rebuild-agent-snapshot
CLASS="${2:-all}"

post_rebuild() {
  local label="$1" url="$2" body code
  echo "== rebuilding $label snapshot"
  body=$(curl -sS -m 3000 -w '\n%{http_code}' -X POST -H "x-migration-secret: $S" "$url")
  code="${body##*$'\n'}"
  body="${body%$'\n'*}"
  echo "${body:0:3000}"
  if [ "$code" != "200" ]; then
    echo "ERROR: $label rebuild failed (HTTP $code)" >&2
    return 1
  fi
}

case "${1:-}" in
  status)
    case "$CLASS" in
      standard)  curl -fsS -m 30 -H "x-migration-secret: $S" "$U"; echo ;;
      developer) curl -fsS -m 30 -H "x-migration-secret: $S" "$U?class=developer"; echo ;;
      all)
        printf 'standard:  '; curl -fsS -m 30 -H "x-migration-secret: $S" "$U"; echo
        printf 'developer: '; curl -fsS -m 30 -H "x-migration-secret: $S" "$U?class=developer"; echo
        ;;
      *) echo "usage: $0 status|rebuild [standard|developer|all]" >&2; exit 2 ;;
    esac
    ;;
  rebuild)
    free_gb=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
    [ "$free_gb" -ge 6 ] || { echo "need >= 6G free, have ${free_gb}G" >&2; exit 1; }
    case "$CLASS" in
      standard)  post_rebuild standard "$U" ;;
      developer) post_rebuild developer "$U?class=developer" ;;
      all)
        post_rebuild standard "$U"
        post_rebuild developer "$U?class=developer"
        ;;
      *) echo "usage: $0 status|rebuild [standard|developer|all]" >&2; exit 2 ;;
    esac
    ;;
  *) echo "usage: $0 status|rebuild [standard|developer|all]" >&2; exit 2 ;;
esac
