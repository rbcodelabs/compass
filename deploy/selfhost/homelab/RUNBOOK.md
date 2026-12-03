# Compass homelab instance (rootless Podman, VM 206 `compass-selfhost`)

> **2026-12-03: VM 206 is the home of this instance; the dev-builder copy is retired and removed.** Everything below applies to the VM (`ssh rick@192.168.68.247`, home `~/compass-lan-test`). Where text still says dev-builder it describes history or the move; the retirement log is in `retired/dev-builder-2026-12-03/`.

Single-operator, private-network deployment of Compass with LAN sign-in and the Podman agent sandbox. **Not for a deployment that serves other users or is reachable from the internet** (shared host kernel; the sandbox API socket is root-equivalent for this user; allowlist egress is not enforced).

| | |
|---|---|
| URL | **`https://compass-selfhost.taila7fd11.ts.net/login`** (tailnet only, see "Tailscale access"). The VM's LAN address `192.168.68.247:3180` answers `/api/health` and `/login` but a browser sign-in only sticks on the .ts.net name. dev-builder (`192.168.68.251:3180`) no longer runs Compass |
| Home | `~/compass-lan-test` (`$COMPASS_HOME`) |
| Runs as | user `rick` on VM 206, rootless; user lingering is enabled so everything starts at boot without a login |
| Prerequisite | Podman 5.x (Quadlet), `loginctl enable-linger rick` |

## Layout

| Piece | Unit / path | Notes |
|---|---|---|
| PostgreSQL 16 | `compass-lan-test-pg.service` (Quadlet) | image pinned by digest; data in the named volume `compass-pgdata` |
| App | `compass-lan-test-app.service` (Quadlet) | image `localhost/compass-lan-test:current`; port 3180; healthcheck on `/api/health`; `Restart=always` |
| Sandbox Podman API | `compass-sbx-podman.service` | isolated storage `~/compass-lan-test/sbx/root`; socket directory `/run/user/1000/compass-sbx-api`; holds the agent base and golden images |
| Backups | `compass-backup.timer` | daily 03:15, `pg_dump -Fc`, keeps 14, in `~/compass-lan-test/backups` (dir 700, files 600) |

Secrets, all mode 600, never in unit files or the repo: `secrets.env` (LAN access code, allowed emails, and when agents are on `COMPASS_AGENTS_ENABLED`, `AGENT_MODEL_PROVIDER`, `CLAUDE_CODE_OAUTH_TOKEN`), `app.env` (auth secret, migration secret, database URLs), `pg.env` (database password), `generated.env` (source for the last two). Non-secret settings: `app.conf.env` (mode 644). Load order: `app.conf.env`, `app.env`, `secrets.env`; later wins.

## Day to day

```
bin/health.sh                                   # everything at once; exit 0 = healthy
systemctl --user status compass-lan-test-app    # also -pg, compass-sbx-podman
systemctl --user restart compass-lan-test-app
```

Logs: `journalctl --user -u compass-lan-test-app -f` (container stdout/stderr; also `podman logs compass-lan-test-app`), `-u compass-lan-test-pg`, `-u compass-sbx-podman`, `-u compass-backup`. Agent sandbox containers (only while a turn runs): `podman --root ~/compass-lan-test/sbx/root --runroot /run/user/1000/compass-sbx ps -a`; their command output is in the container under `/tmp/.compass-cmd/*/{out,err,exit}`.

## Agents on / off

`bin/enable-agents.sh` prompts for `claude setup-token`'s token with a hidden prompt, writes `secrets.env` (mode 600, no duplicates, previous copy kept as `secrets.env.last-backup`), restarts the app and health-checks it. `--disable` turns agents off and removes the token; `--rollback` restores the previous file. The golden image must exist (`bin/rebuild-golden.sh status`).

## Backup and restore

```
bin/backup-db.sh                                 # now (the timer does this daily)
bin/restore-db.sh --verify backups/FILE.dump     # restore into a throwaway database, print counts, drop it; safe while running
bin/restore-db.sh --replace backups/FILE.dump    # stops the app, takes a fresh backup first, restores over the live DB, starts the app
```

The dumps hold all application data including any stored secrets the app keeps; treat them like `secrets.env`. They are not copied off the host: to survive disk loss, copy `backups/` somewhere else on a schedule you choose. Whole-volume copy (cold): `podman stop compass-lan-test-app compass-lan-test-pg; podman volume export compass-pgdata > pgdata.tar`.

## Rollback image pin

`bin/pin-previous.sh` (run by `upgrade.sh` and `rollback.sh`) keeps a created, never-started container `compass-lan-test-previous-pin` on `localhost/compass-lan-test:previous`, so the host's daily janitor (`podman image prune -a --filter until=72h`) cannot remove the rollback image. Verify with `~/bin/devbuilder-janitor.sh --dry-run`: the previous image must not appear in the WOULD list.

## Upgrade, and rollback

Images are pinned by git SHA (`localhost/compass-lan-test:<sha12>`); `current` and `previous` are moved by the scripts.

```
# 1. from a workstation, put the source tree for the version at ~/compass-lan-test/src
git archive <ref> | ssh dev-builder 'cd ~/compass-lan-test/src && tar -x --overwrite -f -'
# 2. on dev-builder
~/compass-lan-test/bin/upgrade.sh <full-git-sha>
~/compass-lan-test/bin/rebuild-golden.sh status     # rebuild if "stale": true
```

`upgrade.sh` checks free disk (>= 8 GB), takes a database backup, builds, retags (`previous` := old `current`), restarts, waits up to 3 minutes for health, applies pending migrations, and **rolls back by itself** if the new version never becomes healthy. Manual rollback: `bin/rollback.sh` (swaps `current` and `previous`; migrations are forward-only, so if the new version changed the schema in a way the old one cannot read, also `bin/restore-db.sh --replace` the pre-upgrade backup). Before the LAN sign-in and sandbox PRs are merged, the source is a local branch that merges them; after the merge it is `main`.

Updating the golden image after changing the agent dependencies: `bin/rebuild-golden.sh rebuild` (needs >= 6 GB free).

## Install / first-time cutover

```
cd deploy/selfhost/homelab && ./bin/install.sh        # files, units, secret files (mode 600); starts nothing
~/compass-lan-test/bin/cutover.sh <old-pg-volume> <existing-app-image-tag>   # one time, from the hand-run containers
```

`cutover.sh` backs up, stops the old containers, copies the data into `compass-pgdata`, starts the Quadlet units, compares user/org/workspace/run counts, and keeps the old containers (renamed `*-old`, stopped) and the old volume as a fallback. Deleting those is a manual decision.

## Do not run the app by hand

The only supported way to start, stop or restart the app is the systemd unit: `systemctl --user restart compass-lan-test-app` (or `bin/enable-agents.sh`, `bin/upgrade.sh`, `bin/rollback.sh`, which all do exactly that). The unit pulls nothing (`Pull=never`) and uses the tag `localhost/compass-lan-test:current`, which `upgrade.sh` and `rollback.sh` maintain; never re-tag images by hand and never `podman rm` the container (systemd would just recreate it, but a hand-run `podman run` with a fixed tag breaks as soon as the tag moves). The old hand-run scripts (`restart-app.sh`, `restart-app-sbx.sh`) are now thin wrappers around the unit and `enable-agents.sh` in the home directory forwards to `bin/enable-agents.sh`.

If the image tag is missing (`podman images | grep compass-lan-test` shows nothing, or the unit fails with "image not known"): find the image by its label and tag it again, for example
`podman images --format '{{.ID}} {{.Labels}}' | grep compass.git-sha` then `podman tag <ID> localhost/compass-lan-test:current`, and `systemctl --user restart compass-lan-test-app`.

## Move to VM 206 (permanent home) and retire dev-builder

1. Hands-on Proxmox steps: `PROXMOX-VM206.md`. 2. From claude-box: `deploy/selfhost/migrate-to-vm.sh --dry-run`, then `deploy/selfhost/migrate-to-vm.sh`.
It installs rootless Podman and the same units on the VM, copies the secrets files (mode 600, hash-compared, never printed), **copies** the pinned app image and the sandbox images with `podman save | load` (byte-identical to what was verified; no source tree, build toolchain or registry token needed on the VM), restores a fresh `pg_dump`, compares row counts for every table on both sides, starts the app, runs the health check, a restart test (app unit, sandbox service, `kill -9`), and one real agent turn. dev-builder is only ever read from. On any failure it stops what it started on the VM and confirms dev-builder is still healthy.
`migrate-to-vm.sh --data-only` repeats just the database copy (do it right before switching people over; stop writes on dev-builder yourself first). The VM serves `http://192.168.68.247:3180`; people sign in again there (cookies are per host).
**dev-builder was retired on 2026-12-03 (Rick's decision, after a final sync with the dev-builder app stopped: row counts equal on all 165 tables, a last full dump kept on the VM, the VM verified with sign-in, a real agent turn with a Compass tool call, restart tests and a backup/restore).** Removed there: the app, database and previous-image pin containers, the `compass-pgdata` volume, the `compass-lan-test` network, the app images (`current`, `previous` and their sha tags), the sandbox Podman service and its store (golden and base images), the user units and Quadlet files, and `~/compass-lan-test`. Not touched: `hiptrip-main-pg`, other projects' containers and volumes, the postgres/node/playwright images. Log with sizes: `retired/dev-builder-2026-12-03/removal.log`.
**The last dev-builder database dump (keep it): `~/compass-lan-test/backups/retired-dev-builder/dev-builder-final-20261203T035730Z.dump` on the VM (mode 600, with a `.sha256`).** It is not rotated by the daily backup. Restore-check it any time with `bin/restore-db.sh --verify <file>`.

## Tailscale access (VM 206, added 2026-12-03)

The VM is a tailnet node `compass-selfhost` (`100.114.192.119`, `compass-selfhost.taila7fd11.ts.net`), joined by approving a login link (no auth key, no Tailscale SSH, no subnet routes, no exit node, `--accept-routes` off). `tailscale serve --bg --https=443 http://127.0.0.1:3180` publishes the app **on the tailnet only** with a real HTTPS certificate; **Funnel is not used and must stay off** (the sign-in is a shared code meant for private networks; `sudo tailscale funnel status` must say "tailnet only").

**URL: `https://compass-selfhost.taila7fd11.ts.net/login`.** `NEXT_PUBLIC_APP_URL` and `AUTH_URL` in `app.conf.env` are that name, so the session cookie is Secure and **sign-in only sticks on that name**. The old LAN address `http://192.168.68.247:3180` still serves `/login` and `/api/health` (health checks, scripts, `bin/e2e-turn.sh` uses the https name), but a browser sign-in there cannot persist (Secure cookie over plain http, and the redirect goes to the .ts.net name). The agent sandbox still calls back over `http://host.containers.internal:3180`.

Checks: `tailscale status`, `sudo tailscale serve status`, `curl -s https://compass-selfhost.taila7fd11.ts.net/api/health`. tailscaled starts at boot; the serve configuration persists across restarts. Reaching it from a device needs that device on the tailnet (the MagicDNS name resolves there; claude-box runs Tailscale in userspace mode, so it needs `tailscale nc` for raw access).

**Remove Tailscale / go back to the plain LAN URL:**
```
sudo tailscale serve --https=443 off
cp ~/compass-lan-test/app.conf.env.pre-tailscale ~/compass-lan-test/app.conf.env     # URLs back to http://192.168.68.247:3180
systemctl --user restart compass-lan-test-app
sudo tailscale logout && sudo apt-get remove -y tailscale
```
Then delete the `compass-selfhost` machine in the Tailscale admin console (that part is yours; it is not done by the scripts). People sign in again after either change. `migrate-to-vm.sh` (full run) rewrites the URLs to `DST_URL`; with Tailscale on, run it with `DST_URL=https://compass-selfhost.taila7fd11.ts.net` or use `--data-only`, which leaves `app.conf.env` alone.

## Merged to `main` (2026-12-03) and pointing VM 206 at it

| PR | Squash commit on `main` | PR head merged | Production deploy |
|---|---|---|---|
| #645 opt-in LAN sign-in | `671bffbe97de1635c8341ee4f04dc8f0fd4d0e47` | `864ce3c8647cfe620ba1b58ffca119c9bd9923be` | `dpl_DA9hzTZfSZMY4ydJASxE8sAQRVu2` READY; `/`, `/login`, `/api/health` 200; feature inert |
| #652 Podman/Docker sandbox provider | `65170e95091707742e3c9a6d7c819247f6b4c1ec` | `6c208c531fecbfc7dbef24962a8752391538cdc8` | `dpl_GuEEvPdf43dGY4UDGzuArAXEAJsK` READY; same probes; feature inert (`COMPASS_LAN_SIGNIN`, `AGENT_SANDBOX_PROVIDER` unset on the Vercel project) |

VM 206 still runs the **locally merged build** (image label `183d5e3f3ce6`). Plan to move it to merged `main` (**not executed; waits for Rick**):

1. **Build tree.** `deploy/selfhost/` (Dockerfile, this directory) is **not in `main`**: it lives only on branch `feat/selfhost-phase1-deploy`. The build tree is therefore `git archive main` at the target commit **plus** `deploy/selfhost/` from that branch (exactly how the current image was built). Decide separately whether to PR `deploy/selfhost/` into `main`; until then the overlay is part of every upgrade.
2. **Before touching anything:** `bin/health.sh`; `bin/backup-db.sh` and copy the dump off the VM; `bin/migrate.sh status` and write down the pending list. **Do not apply migrations blindly:** `upgrade.sh` runs `migrate.sh apply` with `{}`, which applies every pending *non-explicit* migration that `main` has gained since the build on the VM (the 14 explicit-only ones stay pending). Review the names first; if any should not run yet, skip `apply` by running the upgrade steps by hand.
3. **Sync and build:** `git archive <main sha> | ssh rick@192.168.68.247 'cd ~/compass-lan-test/src && tar -x --overwrite -f -'`, overlay `deploy/selfhost/`, then `bin/upgrade.sh <full main sha>` (needs >= 8 GB free; the VM has 8 GiB RAM + 4 GB swap, so the Next build is slower than on dev-builder). It tags the image by sha, sets `previous` to the current one, pins it (`bin/pin-previous.sh`), restarts, waits up to 3 minutes for health and **rolls back by itself** if it never becomes healthy.
4. **Verify:** `bin/health.sh`; `https://compass-selfhost.taila7fd11.ts.net/api/health` and `/login`; `bin/e2e-turn.sh` (plain reply) and `bin/e2e-turn.sh --expect opportunit "<list_opportunities prompt>"`; restart the app and the sandbox service; `bin/rebuild-golden.sh status` (rebuild only if it says stale; needs >= 6 GB free).
5. **Rollback:** `bin/rollback.sh` swaps `current` and `previous` and restarts. If a migration ran that the old build cannot read, also `bin/restore-db.sh --replace <pre-upgrade dump>`. Nothing in this procedure touches Proxmox, the tailnet admin, or the Tailscale serve configuration.

## Troubleshooting

- Chat turn fails immediately with `401 OAuth access token is invalid`: the token is rejected; run `claude setup-token` again and `bin/enable-agents.sh`.
- Chat spins with no events: the sandbox cannot reach the app. Check `AGENT_SANDBOX_DOCKER_APP_URL` (rootless Podman cannot reach the host's own LAN IP; `http://host.containers.internal:3180` works).
- `ENOSPC` during a build or golden image commit: free space (`podman image prune` only touches images nothing uses; never `podman system prune -a` on this host, which also runs other projects' containers).
- After a reboot nothing is running: `loginctl show-user rick -p Linger` must say `yes`; `systemctl --user status compass-lan-test-app`.
