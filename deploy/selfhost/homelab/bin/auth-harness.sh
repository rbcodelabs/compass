#!/usr/bin/env bash
# Manage subscription credentials for homelab ACP harnesses (AGENT_SANDBOX_PROVIDER=docker).
# Credentials are stored under $COMPASS_HOME/harness-auth (mode 700, files mode 600),
# never baked into container images, never committed to git, and never printed to stdout.
#
# Usage:
#   auth-harness.sh status
#   auth-harness.sh antigravity [--import /path/to/antigravity-oauth-token]
#   auth-harness.sh opencode-acp [--import /path/to/auth.json]
set -euo pipefail
umask 077

COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"
AUTH_ROOT="$COMPASS_HOME/harness-auth"
mkdir -p "$AUTH_ROOT"
chmod 700 "$AUTH_ROOT"

atomic_install() {
  local src="$1" dst="$2"
  local dir; dir="$(dirname "$dst")"
  mkdir -p "$dir"
  chmod 700 "$dir"
  local tmp="${dst}.tmp.$$"
  install -m 0600 "$src" "$tmp"
  mv -f "$tmp" "$dst"
}

check_status() {
  local name="$1" rel="$2"
  local p="$AUTH_ROOT/$rel"
  if [ -f "$p" ] && [ ! -L "$p" ] && [ -s "$p" ]; then
    local mode mtime
    mode="$(stat -c '%a' "$p")"
    mtime="$(stat -c '%y' "$p" | cut -d. -f1)"
    echo "  $name: present (mode=$mode, updated=$mtime)"
  else
    echo "  $name: missing ($rel)"
  fi
}

case "${1:-}" in
  status)
    echo "Harness auth store: $AUTH_ROOT"
    check_status "antigravity" "antigravity/antigravity-oauth-token"
    check_status "opencode-acp" "opencode-acp/auth.json"
    ;;

  antigravity)
    dst="$AUTH_ROOT/antigravity/antigravity-oauth-token"
    if [ "${2:-}" = "--import" ]; then
      src="${3:?usage: $0 antigravity --import /path/to/antigravity-oauth-token}"
      [ -f "$src" ] && [ -s "$src" ] || { echo "source token file missing or empty: $src" >&2; exit 1; }
      atomic_install "$src" "$dst"
      echo "imported antigravity subscription token into $dst (mode 600)"
    else
      AGY_BIN="${AGY_BIN:-$(command -v agy || echo "$HOME/.local/bin/agy")}"
      [ -x "$AGY_BIN" ] || { echo "agy binary not found (set AGY_BIN or use --import)" >&2; exit 1; }
      tmp_home="$(mktemp -d)"
      trap 'rm -rf "$tmp_home"' EXIT
      HOME="$tmp_home" "$AGY_BIN" acp --login
      src="$tmp_home/.gemini/antigravity-cli/antigravity-oauth-token"
      [ -f "$src" ] && [ -s "$src" ] || { echo "login did not produce antigravity-oauth-token" >&2; exit 1; }
      atomic_install "$src" "$dst"
      echo "saved antigravity subscription token to $dst (mode 600)"
    fi
    ;;

  opencode-acp)
    dst="$AUTH_ROOT/opencode-acp/auth.json"
    if [ "${2:-}" = "--import" ]; then
      src="${3:?usage: $0 opencode-acp --import /path/to/auth.json}"
      [ -f "$src" ] && [ -s "$src" ] || { echo "source auth.json missing or empty: $src" >&2; exit 1; }
      atomic_install "$src" "$dst"
      echo "imported opencode auth.json into $dst (mode 600)"
    else
      OC_BIN="${OPENCODE_BIN:-$(command -v opencode || true)}"
      [ -x "$OC_BIN" ] || { echo "opencode binary not found (set OPENCODE_BIN or use --import)" >&2; exit 1; }
      tmp_xdg="$(mktemp -d)"
      trap 'rm -rf "$tmp_xdg"' EXIT
      XDG_DATA_HOME="$tmp_xdg/data" XDG_CONFIG_HOME="$tmp_xdg/config" "$OC_BIN" auth login
      src="$tmp_xdg/data/opencode/auth.json"
      [ -f "$src" ] && [ -s "$src" ] || { echo "login did not produce auth.json" >&2; exit 1; }
      atomic_install "$src" "$dst"
      echo "saved opencode auth.json to $dst (mode 600)"
    fi
    ;;

  *)
    echo "usage: $0 status | antigravity [--import PATH] | opencode-acp [--import PATH]" >&2
    exit 2
    ;;
esac
