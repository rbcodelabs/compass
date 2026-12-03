#!/usr/bin/env bash
# Move a running Compass homelab instance from one host (SRC) to a new VM (DST), without touching the source host.
#
#   migrate-to-vm.sh --dry-run            print every step; run only read-only checks on SRC (and on DST if it already exists)
#   migrate-to-vm.sh                      full move: runtime, units, secrets, images, data, start, checks, restart test, agent turn
#   migrate-to-vm.sh --data-only          re-sync only the database (dump from SRC, restore on DST, counts) and restart the app on DST
#   migrate-to-vm.sh --no-agent-turn      skip the real agent turn (for example while the Claude token is not valid)
#   migrate-to-vm.sh --skip-images        images already loaded on DST
#
# Environment (defaults in brackets):
#   SRC   ssh target of the live instance (required, e.g. user@old-host)   DST   ssh target of the new VM (required, e.g. user@vm-ip)
#   DST_URL   URL the new VM will serve [http://<host part of DST>:3180]
#
# What it never does: stop, restart, modify or delete anything on SRC. On SRC it only reads: `podman save`, `pg_dump`, `cat` of the secret
# files into an ssh pipe (never printed), row counts, health checks. If a step on DST fails, it stops the units it started on DST and
# confirms SRC is still healthy: the source host stays the live instance. Secrets are copied over ssh with umask 077 and compared by hash
# (only "match"/"MISMATCH" is printed). Run it from any machine that can ssh to both hosts.
set -uo pipefail

SRC="${SRC:?set SRC to the ssh target of the live instance, e.g. SRC=user@old-host}"; DST="${DST:?set DST to the ssh target of the new VM, e.g. DST=user@vm-ip}"
DST_HOST="${DST#*@}"; DST_URL="${DST_URL:-http://$DST_HOST:3180}"
HOME_DIR=compass-lan-test                                  # same directory name on both hosts: the unit files use %h/compass-lan-test
HERE="$(cd "$(dirname "$0")" && pwd)"
DRY=0; DATA_ONLY=0; AGENT_TURN=1; IMAGES=1
for a in "$@"; do case "$a" in
  --dry-run) DRY=1;; --data-only) DATA_ONLY=1;; --no-agent-turn) AGENT_TURN=0;; --skip-images) IMAGES=0;;
  -h|--help) sed -n 2,22p "$0"; exit 0;; *) echo "unknown argument: $a" >&2; exit 2;; esac; done
TS=$(date -u +%Y%m%dT%H%M%SZ); WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
SSHO=(-o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new)
src() { ssh "${SSHO[@]}" "$SRC" "$@"; }                    # read-only use only
dst() { ssh "${SSHO[@]}" "$DST" "$@"; }
say() { printf '\n== %s\n' "$*"; }
dry() { echo "   DRY-RUN would: $*"; }
STARTED_ON_DST=0
rollback() {
  local why="$1"; echo; echo "!! FAILED: $why" >&2
  if [ "$DRY" = 0 ] && [ "$STARTED_ON_DST" = 1 ]; then
    echo "!! stopping the units this script started on the VM (data and files are left in place for inspection)" >&2
    dst 'systemctl --user stop compass-lan-test-app compass-lan-test-pg compass-sbx-podman 2>&1 | tail -1' >&2 || true
  fi
  echo "!! the source host $SRC was never modified. Live instance check:" >&2
  src '~/compass-lan-test/bin/health.sh | tail -10' >&2 || echo "!! could not reach $SRC" >&2
  echo "!! $SRC remains the live copy. Nothing to roll back there." >&2
  exit 1
}
need() { "$@" || rollback "step failed: $*"; }

# ---------------------------------------------------------------------------------------------------------------------------------
say "0. Preflight"
src 'echo "SRC: $(hostname) | podman $(podman --version | cut -d" " -f3) | $(. /etc/os-release; echo $PRETTY_NAME)"' || rollback "cannot ssh to $SRC"
if [ "$DATA_ONLY" = 1 ]; then
  # Final sync: the source app is stopped on purpose (no more writes); only its database has to be up.
  src 'podman exec compass-lan-test-pg pg_isready -U compass -d compass >/dev/null' && echo "SRC database: ready (data-only: the source app may be stopped)" || rollback "the source database on $SRC is not ready"
  src 'curl -fsS -o /dev/null -m5 http://127.0.0.1:3180/api/health' && echo "NOTE: the source app is still running; writes can still happen (stop it first for a final sync)"
else
  src '~/compass-lan-test/bin/health.sh >/dev/null' && echo "SRC health: ok" || rollback "the live instance on $SRC is not healthy; fix it first"
fi
SRC_PODMAN=$(src 'podman --version | cut -d" " -f3')
if dst true 2>/dev/null; then
  echo "DST: $(dst 'echo "$(hostname) | podman $(podman --version 2>/dev/null | cut -d" " -f3) | $(. /etc/os-release; echo $PRETTY_NAME) | $(nproc) vCPU | $(free -m | awk "/Mem:/{print \$2}") MiB"')"
  FREE_GB=$(dst 'df -BG --output=avail / | tail -1 | tr -dc 0-9'); echo "DST free disk: ${FREE_GB}G"; [ "${FREE_GB:-0}" -ge 25 ] || rollback "need >= 25G free on the VM"
  if [[ "$DST_HOST" =~ ^[0-9.]+$ ]]; then [ "$(dst "ip -4 -o addr show | grep -c \"$DST_HOST/\"")" -ge 1 ] && echo "DST has $DST_HOST" || echo "WARN: the VM does not have $DST_HOST (DST_URL=$DST_URL)"; fi
  if [ "$DATA_ONLY" = 1 ]; then echo "DST port check skipped (data-only: the VM app is expected to be running)"
  else dst 'ss -ltn | grep -q ":3180 "' && rollback "port 3180 is already in use on the VM" || echo "DST port 3180 free"; fi
  DST_UP=1
else
  [ "$DRY" = 1 ] && { echo "DST $DST not reachable (VM not created yet?): dry-run continues without it"; DST_UP=0; } || rollback "cannot ssh to $DST"
fi
run_dst() { if [ "$DRY" = 1 ]; then dry "on $DST: $*"; else need dst "$@"; fi; }

# ---------------------------------------------------------------------------------------------------------------------------------
if [ "$DATA_ONLY" = 0 ]; then
say "1. Runtime on the VM (rootless Podman + Quadlet, same as the source host: podman $SRC_PODMAN)"
run_dst 'sudo -n true && sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq podman uidmap passt netavark aardvark-dns crun conmon fuse-overlayfs curl zstd jq python3 postgresql-client'
run_dst 'sudo loginctl enable-linger "$USER" && loginctl show-user "$USER" -p Linger'
run_dst 'if ! swapon --show | grep -q .; then sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile >/dev/null && sudo swapon /swapfile; fi; grep -q "^/swapfile" /etc/fstab || { [ -f /swapfile ] && echo "/swapfile none swap sw 0 0" | sudo tee -a /etc/fstab >/dev/null; }; swapon --show --noheadings'
[ "$DRY" = 1 ] || { DV=$(dst 'podman --version | cut -d" " -f3'); echo "DST podman $DV (SRC $SRC_PODMAN)"; [ "${DV%%.*}" = "${SRC_PODMAN%%.*}" ] || rollback "podman major version differs ($DV vs $SRC_PODMAN)"; dst 'podman info --format "{{.Host.RootlessNetworkCmd}}"' | grep -q pasta || echo "WARN: rootless network is not pasta; host.containers.internal behaviour may differ"; }

say "2. Secrets (copied over ssh, mode 600, never printed) and configuration"
if [ "$DRY" = 1 ]; then dry "copy ~/$HOME_DIR/secrets.env and generated.env from $SRC to $DST (umask 077), compare sha256, print only match/MISMATCH"
else
  need dst "umask 077; mkdir -p ~/$HOME_DIR"
  for f in secrets.env generated.env; do
    src "cat ~/$HOME_DIR/$f" | dst "umask 077; cat > ~/$HOME_DIR/$f; chmod 600 ~/$HOME_DIR/$f" || rollback "copying $f failed"
    a=$(src "sha256sum ~/$HOME_DIR/$f | cut -d' ' -f1"); b=$(dst "sha256sum ~/$HOME_DIR/$f | cut -d' ' -f1")
    [ "$a" = "$b" ] && echo "$f: copied, hash match, mode $(dst "stat -c %a ~/$HOME_DIR/$f")" || rollback "$f hash MISMATCH after copy"
  done
fi
# app.conf.env is not secret: copy it and point the URLs at the VM.
if [ "$DRY" = 1 ]; then dry "copy app.conf.env with AUTH_URL/NEXT_PUBLIC_APP_URL=$DST_URL and AGENT_SANDBOX_DOCKER_APP_URL=http://host.containers.internal:<port>"
else
  PORT="${DST_URL##*:}"
  src "cat ~/$HOME_DIR/app.conf.env" | sed -E "s#^(AUTH_URL|NEXT_PUBLIC_APP_URL)=.*#\1=$DST_URL#; s#^(AGENT_SANDBOX_DOCKER_APP_URL)=.*#\1=http://host.containers.internal:$PORT#" > "$WORK/app.conf.env"
  dst "cat > ~/$HOME_DIR/app.conf.env && chmod 644 ~/$HOME_DIR/app.conf.env" < "$WORK/app.conf.env" || rollback "copying app.conf.env failed"
  echo "app.conf.env: URLs set to $DST_URL"
fi

say "3. Units and helper scripts (deploy/selfhost/homelab via install.sh)"
if [ "$DRY" = 1 ]; then dry "tar $HERE/homelab to $DST:~/$HOME_DIR/homelab-src and run bin/install.sh (units, mode-600 env files, healthcheck, runbook)"
else
  tar -C "$HERE" -c homelab | dst "rm -rf ~/$HOME_DIR/homelab-src && mkdir -p ~/$HOME_DIR/homelab-src && tar -x -C ~/$HOME_DIR/homelab-src" || rollback "copying homelab files failed"
  need dst "cd ~/$HOME_DIR/homelab-src/homelab && ./bin/install.sh"
fi

if [ "$IMAGES" = 1 ]; then
say "4. Images: COPIED from $SRC (podman save | load), not rebuilt"
cat <<'WHY'
   Why copy: the VM runs byte-identical images to the ones already verified end to end (same git-sha label), it needs no source tree, build
   toolchain or private registry token, and it takes minutes instead of a ~10 minute build plus the ~2 minute golden image build and ~6 GB of
   scratch space. A rebuild is only for a NEW version (bin/upgrade.sh), which the runbook covers.
WHY
APP_ID=$(src 'podman image inspect localhost/compass-lan-test:current --format "{{.Id}}"' | cut -c1-12); APP_SHA=$(src 'podman image inspect localhost/compass-lan-test:current --format "{{index .Labels \"compass.git-sha\"}}"')
GOLD=$(src 'podman --root ~/compass-lan-test/sbx/root --runroot /run/user/1000/compass-sbx images --format "{{.Repository}}:{{.Tag}}" | grep "compass-agent-golden"' | head -1)
PGIMG=$(src "grep -E '^Image=' ~/.config/containers/systemd/compass-lan-test-pg.container | cut -d= -f2")
echo "app image: current = $APP_ID (label $APP_SHA) | golden: $GOLD | postgres: $PGIMG"
[ -n "$APP_ID" ] && [ -n "$GOLD" ] || rollback "could not identify the app/golden images on $SRC"
if [ "$DRY" = 1 ]; then
  dry "app image: ssh $SRC 'podman save localhost/compass-lan-test:current' | zstd | ssh $DST 'zstd -d | podman load', then tag :current and :${APP_SHA:0:12}"
  dry "sandbox store: save $GOLD and localhost/compass-agent-base:latest from the isolated store on $SRC, load into the VM's isolated store (~/$HOME_DIR/sbx/root)"
  dry "postgres: podman pull $PGIMG (pinned by digest)"
else
  src 'podman save localhost/compass-lan-test:current | zstd -3 -T0' | dst 'zstd -d | podman load' >/dev/null || rollback "app image transfer failed"
  need dst "id=\$(podman image inspect localhost/compass-lan-test:current --format '{{.Id}}'); [ \"\${id:0:12}\" = \"$APP_ID\" ] && podman tag localhost/compass-lan-test:current localhost/compass-lan-test:${APP_SHA:0:12} && echo 'app image id matches the source: $APP_ID'"
  need dst "mkdir -p ~/$HOME_DIR/sbx/root /run/user/\$(id -u)/compass-sbx"
  # One archive per image: `podman save A B` without --multi-image-archive makes `load` put BOTH tags on the first image.
  for img in "$GOLD" localhost/compass-agent-base:latest; do
    src "podman --root ~/$HOME_DIR/sbx/root --runroot /run/user/1000/compass-sbx save $img | zstd -3 -T0" | dst "zstd -d | podman --root ~/$HOME_DIR/sbx/root --runroot /run/user/\$(id -u)/compass-sbx load" >/dev/null || rollback "sandbox image transfer failed ($img)"
  done
  need dst "podman --root ~/$HOME_DIR/sbx/root --runroot /run/user/\$(id -u)/compass-sbx images --format '{{.Repository}}:{{.Tag}} {{.Size}}'"
  need dst "podman pull -q $PGIMG >/dev/null && echo 'postgres image pulled by digest'"
fi
fi
fi  # DATA_ONLY

# ---------------------------------------------------------------------------------------------------------------------------------
say "5. Database: consistent row counts on SRC, fresh pg_dump, restore on DST, counts after"
COUNT_SQL="select table_name||'='||(xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text from information_schema.tables where table_schema='compass_prod' and table_type='BASE TABLE' order by table_name"
src_counts() { src "podman exec -i compass-lan-test-pg psql -U compass -d compass -At" <<< "$COUNT_SQL"; }
src_counts > "$WORK/src.before" || rollback "could not read source row counts"
echo "SRC: $(wc -l < "$WORK/src.before") tables; key tables: $(grep -E '^(users|organizations|workspaces|organization_members|workspace_members|agent_runs|agent_messages)=' "$WORK/src.before" | tr '\n' ' ')"
if [ "$DRY" = 1 ]; then
  dry "pg_dump -Fc on $SRC (read-only), counts again (must equal the first read, else the source moved: retry)"
  dry "on $DST: start sbx + pg units, wait ready, stop the app, pg_restore --clean --if-exists --no-owner, count every table, diff against SRC"
  src 'podman exec compass-lan-test-pg pg_dump -U compass -d compass -Fc' | wc -c | awk '{print "   (read-only check) pg_dump produced "$1" bytes"}'
else
  src 'podman exec compass-lan-test-pg pg_dump -U compass -d compass -Fc' > "$WORK/compass.dump" || rollback "pg_dump failed on $SRC"
  src_counts > "$WORK/src.after" || rollback "could not re-read source row counts"
  if ! diff -q "$WORK/src.before" "$WORK/src.after" >/dev/null; then diff "$WORK/src.before" "$WORK/src.after" | head -8; rollback "the source database changed while dumping; run again (or --data-only) when it is quiet"; fi
  echo "dump: $(stat -c %s "$WORK/compass.dump") bytes, source counts stable during the dump"
  need dst 'systemctl --user daemon-reload; systemctl --user enable compass-sbx-podman.service compass-backup.timer >/dev/null 2>&1; systemctl --user start compass-backup.timer compass-sbx-podman compass-lan-test-pg'; STARTED_ON_DST=1
  need dst 'for _ in $(seq 40); do podman exec compass-lan-test-pg pg_isready -U compass -d compass >/dev/null 2>&1 && exit 0; sleep 2; done; exit 1'
  dst 'systemctl --user stop compass-lan-test-app 2>/dev/null; true'
  dst 'podman exec -i compass-lan-test-pg pg_restore -U compass -d compass --clean --if-exists --no-owner' < "$WORK/compass.dump" 2> "$WORK/restore.err"; rc=$?
  [ $rc -le 1 ] || { head -5 "$WORK/restore.err" >&2; rollback "pg_restore failed (exit $rc)"; }
  [ $rc -eq 0 ] || echo "pg_restore finished with warnings (exit 1): $(grep -c . "$WORK/restore.err") lines, e.g. $(head -1 "$WORK/restore.err" | cut -c1-120)"
  dst "podman exec -i compass-lan-test-pg psql -U compass -d compass -At" <<< "$COUNT_SQL" > "$WORK/dst.counts" || rollback "could not read VM row counts"
  if diff "$WORK/src.after" "$WORK/dst.counts" > "$WORK/counts.diff"; then
    echo "ROW COUNTS MATCH on all $(wc -l < "$WORK/dst.counts") tables. Key tables on the VM: $(grep -E '^(users|organizations|workspaces|organization_members|workspace_members|agent_runs|agent_messages)=' "$WORK/dst.counts" | tr '\n' ' ')"
  else head -12 "$WORK/counts.diff"; rollback "row counts differ between $SRC and the VM"; fi
fi

# ---------------------------------------------------------------------------------------------------------------------------------
say "6. Start the app on the VM, health, migrations, golden image"
if [ "$DRY" = 1 ]; then dry "systemctl --user start compass-lan-test-app; bin/health.sh; bin/migrate.sh status; bin/rebuild-golden.sh status (must not be stale)"
else
  need dst 'systemctl --user start compass-lan-test-app; for _ in $(seq 60); do curl -fsS -o /dev/null -m5 http://127.0.0.1:3180/api/health && exit 0; sleep 3; done; exit 1'
  need dst '~/compass-lan-test/bin/health.sh'
  dst '~/compass-lan-test/bin/migrate.sh status | head -c 300; echo'
  GS=$(dst '~/compass-lan-test/bin/rebuild-golden.sh status'); echo "golden image: $GS" | cut -c1-260
  echo "$GS" | grep -q '"stale":false' || echo "WARN: golden image reported stale or missing on the VM: bin/rebuild-golden.sh rebuild"
  echo "from here on the VM is a working copy at $DST_URL; $SRC is untouched and still live"
fi

say "7. Restart test on the VM"
if [ "$DRY" = 1 ]; then dry "restart the app unit, restart the sandbox Podman service (app must still reach it), kill -9 the app container (systemd must recover it), health after each"
else
  waitok() { dst 'for _ in $(seq 60); do curl -fsS -o /dev/null -m5 http://127.0.0.1:3180/api/health && exit 0; sleep 3; done; exit 1'; }
  need dst 'systemctl --user restart compass-lan-test-app'; waitok || rollback "app not healthy after restart"; echo "restart app unit: healthy"
  need dst 'systemctl --user restart compass-sbx-podman; sleep 3; podman exec compass-lan-test-app podman ps -a >/dev/null'; echo "restart sandbox service: app still reaches the sandbox API"
  dst 'podman kill compass-lan-test-app >/dev/null; sleep 5'; waitok || rollback "app did not recover after kill -9"; echo "kill -9: recovered by systemd"
  need dst '~/compass-lan-test/bin/health.sh'
fi

say "8. Sign-in and one real agent turn on the VM"
if [ "$DRY" = 1 ]; then dry "bin/e2e-turn.sh on the VM: LAN sign-in, POST /api/agent/turn 'reply with the single word ok' (SUCCEEDED + stored reply), then a second turn that calls the Compass list_opportunities tool (reply must mention opportunities, no MCP/OAuth errors in the app log)"
elif [ "$AGENT_TURN" = 0 ]; then echo "skipped (--no-agent-turn): the VM is NOT yet proven end to end"
else
  dst '~/compass-lan-test/bin/e2e-turn.sh "reply with the single word ok"' | tee "$WORK/turn.txt" || rollback "the agent turn did not succeed on the VM (see output above)"
  echo "-- second turn: Compass tools through the in-app MCP endpoint"
  dst "~/compass-lan-test/bin/e2e-turn.sh --expect 'opportunit' 'Call the Compass list_opportunities tool for this workspace and tell me exactly what it returned, including any error text.'" | tee -a "$WORK/turn.txt" || rollback "the Compass-tools turn did not succeed on the VM (see output above)"
fi

say "8b. Backup and restore check on the VM (the daily timer is enabled above)"
if [ "$DRY" = 1 ]; then dry "bin/backup-db.sh then bin/restore-db.sh --verify on the newest dump (scratch database, dropped afterwards)"
else need dst '~/compass-lan-test/bin/backup-db.sh && ~/compass-lan-test/bin/restore-db.sh --verify "$(ls -1t ~/compass-lan-test/backups/compass-*.dump | head -1)" && systemctl --user list-timers --no-pager | grep compass-backup | cut -c1-110'; fi

say "9. Report"
if [ "$DRY" = 1 ]; then echo "dry-run complete: nothing was changed on $SRC or $DST."
else
  { echo "migration $TS: $SRC -> $DST ($DST_URL)"; echo "app image: ${APP_ID:-unchanged} ${APP_SHA:-}"; cat "$WORK/counts.diff" 2>/dev/null; echo "row counts: match"; [ -f "$WORK/turn.txt" ] && cat "$WORK/turn.txt"; } | dst "cat > ~/$HOME_DIR/migration-report-$TS.txt"
  echo "VM is up and verified at $DST_URL. report: $DST:~/$HOME_DIR/migration-report-$TS.txt"
  echo "$SRC is untouched and still live. Retire it only after you approve: see homelab/RUNBOOK.md 'Move to a new VM and retire the old host'."
fi
