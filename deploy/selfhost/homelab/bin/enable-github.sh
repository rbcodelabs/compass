#!/usr/bin/env bash
# Give the in-app agent a shell with git/GitHub access on approved repos, using YOUR GitHub App (self-host path: the app signs its
# own tokens; on Vercel the connector does this). Run it yourself: the private key never goes through chat or a script argument.
#
#   ./enable-github.sh --app-id 5418066 --key-file /path/to/key.pem     read the downloaded .pem, set both values, restart, check
#   ./enable-github.sh --app-id 5418066                                 prompt (hidden) for the path to the .pem
#   ./enable-github.sh --disable                                        remove both values, restart
#   ./enable-github.sh --rollback                                       restore the secrets.env saved by the last change, restart
#
# It stores COMPASS_GITHUB_APP_ID and COMPASS_GITHUB_APP_PRIVATE_KEY (the PEM on one line with \n escapes, which the app accepts) in
# secrets.env (mode 600), checks the key with GitHub (prints only the app slug), and never prints the key.
# The workspace must also approve repos: Settings -> Agent GitHub access. Delete the .pem afterwards (the key lives in secrets.env now).
# Test hooks: SECRETS_FILE=/path  NO_RESTART=1  SKIP_GITHUB_CHECK=1
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

SECRETS_FILE="${SECRETS_FILE:-$PWD/secrets.env}"
RESTART_CMD="${RESTART_CMD:-systemctl --user restart compass-lan-test-app}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3180/api/health}"
APP_CONTAINER="${APP_CONTAINER:-compass-lan-test-app}"
BACKUP="$SECRETS_FILE.last-backup"
KEYS='COMPASS_GITHUB_APP_ID|COMPASS_GITHUB_APP_PRIVATE_KEY'

mode="enable"; app_id=""; key_file=""
while [ $# -gt 0 ]; do
  case "$1" in
    --disable) mode="disable" ;;
    --rollback) mode="rollback" ;;
    --app-id) app_id="${2:?--app-id needs a value}"; shift ;;
    --key-file) key_file="${2:?--key-file needs a path}"; shift ;;
    -h|--help) sed -n 2,14p "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

[ -f "$SECRETS_FILE" ] || { echo "missing $SECRETS_FILE" >&2; exit 1; }

rewrite() {
  local tmp; tmp="$(mktemp "$SECRETS_FILE.XXXXXX")"
  grep -Ev "^(${KEYS})=" "$SECRETS_FILE" > "$tmp" || true
  for line in "$@"; do printf '%s\n' "$line" >> "$tmp"; done
  cp -p "$SECRETS_FILE" "$BACKUP"; chmod 600 "$BACKUP"
  chmod 600 "$tmp"; mv "$tmp" "$SECRETS_FILE"
}

restart_and_check() {
  if [ "${NO_RESTART:-0}" = "1" ]; then echo "NO_RESTART=1: file updated, app not restarted."; return 0; fi
  echo "restarting with $RESTART_CMD ..."
  $RESTART_CMD | tail -1
  for _ in $(seq 40); do curl -fsS -o /dev/null "$HEALTH_URL" 2>/dev/null && break; sleep 2; done
  curl -fsS -o /dev/null "$HEALTH_URL" && echo "health: ok" || { echo "health: FAILED. Roll back with: $0 --rollback" >&2; exit 1; }
  # Presence and shape only, never the value: it must start with the PEM header and still hold its line breaks (as \n escapes or real newlines).
  podman exec "$APP_CONTAINER" sh -c 'k="$COMPASS_GITHUB_APP_PRIVATE_KEY"; case "$k" in -----BEGIN*) shape=pem-header-ok;; "") shape=unset;; *) shape=BAD-shape;; esac; echo "in container: COMPASS_GITHUB_APP_ID=${COMPASS_GITHUB_APP_ID:-unset} private key: $shape, ${#k} chars"' || true
}

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

# Sign a short GitHub App JWT with the key and ask GitHub who we are. Prints only the app slug.
github_check() {
  local pem="$1" id="$2" now h p sig jwt out
  now=$(date +%s)
  h=$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)
  p=$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' "$((now - 60))" "$((now + 300))" "$id" | b64url)
  sig=$(printf '%s.%s' "$h" "$p" | openssl dgst -sha256 -sign "$pem" | b64url)
  jwt="$h.$p.$sig"
  out=$(curl -fsS -m 20 -H "Authorization: Bearer $jwt" -H "Accept: application/vnd.github+json" https://api.github.com/app) \
    || { echo "GitHub rejected the key/app id (wrong key for this app, or clock skew). Nothing changed." >&2; return 1; }
  printf 'GitHub accepts the key for app: %s\n' "$(printf '%s' "$out" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("slug","?"))')"
}

case "$mode" in
  rollback)
    [ -f "$BACKUP" ] || { echo "no backup at $BACKUP" >&2; exit 1; }
    cp -p "$BACKUP" "$SECRETS_FILE"; chmod 600 "$SECRETS_FILE"
    echo "restored $SECRETS_FILE from the last backup."
    restart_and_check ;;
  disable)
    rewrite
    echo "GitHub App values removed."
    restart_and_check ;;
  enable)
    case "$app_id" in ""|*[!0-9]*) echo "--app-id must be the numeric GitHub App ID" >&2; exit 2 ;; esac
    if [ -z "$key_file" ]; then
      [ -r /dev/tty ] || { echo "no terminal; pass --key-file" >&2; exit 1; }
      printf 'Path to the downloaded .pem: ' > /dev/tty; IFS= read -r key_file < /dev/tty
    fi
    [ -r "$key_file" ] || { echo "cannot read $key_file" >&2; exit 1; }
    head -1 "$key_file" | grep -q -- '-----BEGIN .*PRIVATE KEY-----' || { echo "that file is not a PEM private key; nothing changed." >&2; exit 1; }
    openssl pkey -in "$key_file" -noout 2>/dev/null || { echo "openssl cannot read that key; nothing changed." >&2; exit 1; }
    if [ "${SKIP_GITHUB_CHECK:-0}" != "1" ]; then github_check "$key_file" "$app_id" || exit 1; fi
    escaped="$(awk 'BEGIN{ORS="\\n"} {sub(/\r$/,""); print}' "$key_file")"
    rewrite "COMPASS_GITHUB_APP_ID=$app_id" "COMPASS_GITHUB_APP_PRIVATE_KEY=$escaped"
    unset escaped
    echo "secrets.env updated (mode $(stat -c %a "$SECRETS_FILE"), previous copy at $BACKUP)."
    restart_and_check
    echo
    echo "Next: delete the downloaded .pem (shred -u $key_file), make sure the workspace approves repos under"
    echo "Settings -> Agent GitHub access, then start a developer-agent chat; it should now have a Bash tool."
    echo "Undo: ./enable-github.sh --rollback   or   ./enable-github.sh --disable" ;;
esac
