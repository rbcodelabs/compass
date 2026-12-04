#!/usr/bin/env bash
# Install (or refresh) the homelab units and helper files into $COMPASS_HOME and the user systemd/Quadlet directories. Idempotent.
# Run from a checkout of deploy/selfhost/homelab:   ./install.sh
# Does not start/stop anything; first-time cutover from the old run-scripts is bin/cutover.sh.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
COMPASS_HOME="${COMPASS_HOME:-$HOME/compass-lan-test}"
umask 077
mkdir -p "$COMPASS_HOME/bin" "$COMPASS_HOME/backups" "$COMPASS_HOME/sbx" "$COMPASS_HOME/artifacts" "$COMPASS_HOME/harness-auth" "$COMPASS_HOME/sandbox-client" "$COMPASS_HOME/state" "$HOME/.config/containers/systemd" "$HOME/.config/systemd/user"
chmod 700 "$COMPASS_HOME/backups" "$COMPASS_HOME/harness-auth"
install -m 0755 "$HERE"/bin/*.sh "$COMPASS_HOME/bin/"
install -m 0644 "$HERE/sandbox-client/Containerfile" "$COMPASS_HOME/sandbox-client/Containerfile"
install -m 0755 "$HERE/sandbox-client/fetch-podman-remote.sh" "$COMPASS_HOME/sandbox-client/fetch-podman-remote.sh"
install -m 0644 "$HERE"/quadlet/* "$HOME/.config/containers/systemd/"
install -m 0644 "$HERE"/systemd/* "$HOME/.config/systemd/user/"
install -m 0644 "$HERE/healthcheck.js" "$COMPASS_HOME/healthcheck.js"
[ -f "$HERE/RUNBOOK.md" ] && install -m 0644 "$HERE/RUNBOOK.md" "$COMPASS_HOME/RUNBOOK.md"
[ -f "$COMPASS_HOME/app.conf.env" ] || install -m 0644 "$HERE/app.conf.env.example" "$COMPASS_HOME/app.conf.env"
RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
printf '[engine]\nimage_copy_tmp_dir="/tmp/compass-sbx-copy"\ntmp_dir="%s/compass-sbx-tmp"\n' "$RUNTIME_DIR" > "$COMPASS_HOME/sbx/containers.conf"
# Secret files derived from generated.env (PGPW, AUTH_SECRET, MIGRATION_SECRET): never printed, always mode 600.
if [ -f "$COMPASS_HOME/generated.env" ]; then
  # shellcheck disable=SC1091
  set -a; . "$COMPASS_HOME/generated.env"; set +a
  : "${PGPW:?generated.env lacks PGPW}" "${AUTH_SECRET:?}" "${MIGRATION_SECRET:?}"
  DBURL="postgresql://compass:${PGPW}@compass-lan-test-pg:5432/compass?sslmode=disable"
  printf 'AUTH_SECRET=%s\nMIGRATION_SECRET=%s\nDATABASE_URL=%s\nDATABASE_MIGRATION_URL=%s\n' "$AUTH_SECRET" "$MIGRATION_SECRET" "$DBURL" "$DBURL" > "$COMPASS_HOME/app.env"
  printf 'POSTGRES_USER=compass\nPOSTGRES_DB=compass\nPOSTGRES_PASSWORD=%s\n' "$PGPW" > "$COMPASS_HOME/pg.env"
fi
for f in app.env pg.env secrets.env generated.env; do [ -f "$COMPASS_HOME/$f" ] && chmod 600 "$COMPASS_HOME/$f"; done
loginctl show-user "$(id -u)" -p Linger | grep -q yes || echo "WARNING: linger is off; run: loginctl enable-linger $USER (needs admin) or units will not start at boot"
systemctl --user daemon-reload
echo "installed. Units: $(ls "$HOME/.config/containers/systemd" | tr '\n' ' ')"
