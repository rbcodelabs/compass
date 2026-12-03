#!/usr/bin/env bash
# Turn the in-app agent on (or off) on this host. Run it yourself: it asks for your token with a hidden prompt.
#
#   ./enable-agents.sh               prompt for CLAUDE_CODE_OAUTH_TOKEN, enable agents, restart, health check
#   ./enable-agents.sh --disable     COMPASS_AGENTS_ENABLED=0 and remove the token + provider lines, restart
#   ./enable-agents.sh --rollback    restore the secrets.env saved by the last enable/disable, restart
#   ./enable-agents.sh --help
#
# Test hooks (nothing here touches the real file unless you leave them unset):
#   SECRETS_FILE=/path   use another secrets file       NO_RESTART=1   edit the file only
#   --token-stdin        read the token from stdin (for tests) instead of the hidden prompt
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."

SECRETS_FILE="${SECRETS_FILE:-$PWD/secrets.env}"
RESTART_CMD="${RESTART_CMD:-systemctl --user restart compass-lan-test-app}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3180/api/health}"
APP_CONTAINER="${APP_CONTAINER:-compass-lan-test-app}"
BACKUP="$SECRETS_FILE.last-backup"
KEYS='CLAUDE_CODE_OAUTH_TOKEN|AGENT_MODEL_PROVIDER|COMPASS_AGENTS_ENABLED'

mode="enable"; token_from_stdin=0
for arg in "$@"; do
  case "$arg" in
    --disable) mode="disable" ;;
    --rollback) mode="rollback" ;;
    --token-stdin) token_from_stdin=1 ;;
    -h|--help) sed -n 2,12p "$0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

[ -f "$SECRETS_FILE" ] || { echo "missing $SECRETS_FILE" >&2; exit 1; }

# Rewrite SECRETS_FILE without the managed keys, then append the given lines. Atomic, mode 600, previous file kept as the one backup.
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
  for _ in $(seq 40); do curl -fsS -o /dev/null "$HEALTH_URL" 2>/dev/null && { echo "health: ok"; break; }; sleep 2; done
  curl -fsS -o /dev/null "$HEALTH_URL" || { echo "health: FAILED. Roll back with: $0 --rollback" >&2; exit 1; }
  # Report presence only, never the value.
  podman exec "$APP_CONTAINER" sh -c 'echo "in container: COMPASS_AGENTS_ENABLED=${COMPASS_AGENTS_ENABLED:-unset} AGENT_MODEL_PROVIDER=${AGENT_MODEL_PROVIDER:-unset} token=$([ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] && echo "set (${#CLAUDE_CODE_OAUTH_TOKEN} chars)" || echo unset)"'
}

case "$mode" in
  rollback)
    [ -f "$BACKUP" ] || { echo "no backup at $BACKUP" >&2; exit 1; }
    cp -p "$BACKUP" "$SECRETS_FILE"; chmod 600 "$SECRETS_FILE"
    echo "restored $SECRETS_FILE from the last backup."
    restart_and_check ;;
  disable)
    rewrite "COMPASS_AGENTS_ENABLED=0"
    echo "agents disabled; token and provider lines removed."
    restart_and_check ;;
  enable)
    if [ "$token_from_stdin" = "1" ]; then
      IFS= read -r token
    else
      [ -r /dev/tty ] || { echo "no terminal for the hidden prompt (use --token-stdin only for tests)" >&2; exit 1; }
      cat <<'TXT'
Get a token (on a machine where Claude Code is signed in to your subscription):

    claude setup-token

It prints a long-lived token starting with sk-ant-oat. Paste it below; nothing is echoed.
TXT
      printf 'CLAUDE_CODE_OAUTH_TOKEN: ' > /dev/tty
      IFS= read -rs token < /dev/tty; printf '\n' > /dev/tty
    fi
    token="${token//[$'\r\n']/}"
    case "$token" in
      "") echo "empty token; nothing changed." >&2; exit 1 ;;
      *[[:space:]]*) echo "token contains whitespace; nothing changed." >&2; exit 1 ;;
      sk-ant-oat*) ;;
      *) echo "that does not look like a setup-token value (expected sk-ant-oat...); nothing changed." >&2; exit 1 ;;
    esac
    rewrite "COMPASS_AGENTS_ENABLED=1" "AGENT_MODEL_PROVIDER=claude-subscription" "CLAUDE_CODE_OAUTH_TOKEN=$token"
    unset token
    echo "secrets.env updated (mode $(stat -c %a "$SECRETS_FILE"), previous copy at $BACKUP)."
    restart_and_check
    cat <<'TXT'

First chat turn:
  1. Open the app's /login page (NEXT_PUBLIC_APP_URL in app.conf.env) and sign in; open your workspace.
  2. Open the chat panel, send:  reply with the single word ok
  3. Watch it start a sandbox (isolated store, only this app's containers):
       podman --root ~/compass-lan-test/sbx/root --runroot /run/user/1000/compass-sbx ps
     and the app log:  podman logs -f compass-lan-test-app
  4. If it fails, the app log names the step: the sandbox boot, the model call, or the callback to the app.
  Undo: ./enable-agents.sh --rollback   (restore previous secrets.env)   or   ./enable-agents.sh --disable
TXT
    ;;
esac
