# Compass homelab instance (rootless Podman)

Single-operator, private-network deployment of Compass with LAN sign-in and the Podman agent sandbox, run from systemd user units on one VM or host. **Not for a deployment that serves other users or is reachable from the internet** (shared host kernel; the sandbox API socket is root-equivalent for this user; allowlist egress is not enforced).

| | |
|---|---|
| URL | `http://<host-ip>:3180/login` on the LAN, or `https://<name>.<tailnet>.ts.net/login` when published with Tailscale (see "Tailscale access"). The sign-in cookie is Secure whenever `NEXT_PUBLIC_APP_URL` is https, so sign in on the URL that matches it |
| Home | `~/compass-lan-test` (`$COMPASS_HOME`) |
| Runs as | a normal user, rootless; user lingering is enabled so everything starts at boot without a login |
| Prerequisite | Podman 5.x (Quadlet), `loginctl enable-linger <user>` |

## Layout

| Piece | Unit / path | Notes |
|---|---|---|
| PostgreSQL 16 | `compass-lan-test-pg.service` (Quadlet) | image pinned by digest; data in the named volume `compass-pgdata` |
| App | `compass-lan-test-app.service` (Quadlet) | image `localhost/compass-lan-test:current`; port 3180; healthcheck on `/api/health`; `Restart=always` |
| Sandbox Podman API | `compass-sbx-podman.service` | isolated storage `~/compass-lan-test/sbx/root`; runroot `/run/user/1000/compass-sbx`; isolated per-boot `tmp_dir` `/run/user/1000/compass-sbx-tmp` (must stay separate from the default `/run/user/1000/libpod/tmp` so Podman recreates `overlay-containers/*/userdata` after a host reboot instead of failing container resume with `userdata/resolv.conf: no such file or directory`); socket directory `/run/user/1000/compass-sbx-api`; holds the agent base and golden images |
| Artifacts | `~/compass-lan-test/artifacts` mounted at `/tmp/compass-artifacts` | with no S3/Blob storage the app keeps capability-pack files, agent session files and import assets here. Without this mount they vanish when the container is recreated and every agent turn fails with `Capability pack artifact not found`. Back it up with the database; the pack can be reinstalled from its settings if lost |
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

> **Split-runner note (VM 206 app + VM 207 runner):** If the base image is rebuilt via `bin/enable-agents.sh`, `CONTAINER_HOST` must point at the tunnel socket so runner VM 207 gets the image (otherwise the image lands on VM 206 and sandboxes on VM 207 fail with HTTP `503` `SANDBOX_IMAGE_MISSING`). When that `503` appears, run `bin/rebuild-golden.sh rebuild` on the homelab host. When `compass-sbx-tunnel.service` is enabled/active, `bin/health.sh` checks `compass-sbx-tunnel` and the runner Podman API (`podman exec compass-lan-test-app podman ps -a`) rather than the local `compass-sbx-podman` unit, so `upgrade.sh` always completes post-upgrade image pruning and `auto-upgrade.sh` never records `state/last-failed-sha` for a running, healthy build.


### Shell and GitHub for developer agents

An agent only gets a Bash tool when the deployment can mint GitHub App tokens and the workspace approved repos (Settings -> Agent GitHub access). On Vercel the connector does this; here run `bin/enable-github.sh --app-id <id> --key-file <downloaded .pem>` yourself (it validates the key with GitHub, writes `secrets.env` mode 600, restarts, never prints the key). Undo with `--rollback` or `--disable`.
## Backup and restore

```
bin/backup-db.sh                                 # now (the timer does this daily)
bin/restore-db.sh --verify backups/FILE.dump     # restore into a throwaway database, print counts, drop it; safe while running
bin/restore-db.sh --replace backups/FILE.dump    # stops the app, takes a fresh backup first, restores over the live DB, starts the app
```

The dumps hold all application data including any stored secrets the app keeps; treat them like `secrets.env`. They are not copied off the host: to survive disk loss, copy `backups/` somewhere else on a schedule you choose. Whole-volume copy (cold): `podman stop compass-lan-test-app compass-lan-test-pg; podman volume export compass-pgdata > pgdata.tar`.

## Rollback image pin

`bin/pin-previous.sh` (run by `upgrade.sh` and `rollback.sh`) keeps a created, never-started container `compass-lan-test-previous-pin` on `localhost/compass-lan-test:previous`, so the host's daily janitor (`podman image prune -a --filter until=72h`) cannot remove the rollback image. If the host runs its own image janitor, run it in dry-run mode: the previous image must not appear in the list of images it would remove.

## Upgrade, and rollback

Images are pinned by git SHA (`localhost/compass-lan-test:<sha12>`); `current` and `previous` are moved by the scripts.

```
# 1. from a workstation, put the source tree for the version at ~/compass-lan-test/src
git archive <ref> | ssh <user>@<host> 'cd ~/compass-lan-test/src && tar -x --overwrite -f -'
# 2. on the host
~/compass-lan-test/bin/upgrade.sh <full-git-sha>
~/compass-lan-test/bin/rebuild-golden.sh status     # rebuild if "stale": true
```

`upgrade.sh` checks free disk (>= 8 GB), takes a database backup, builds, **warms the new image up** (see below), retags (`previous` := old `current`), restarts, waits for health (`bin/wait-healthy.sh`), applies pending migrations, and **rolls back by itself** if the new version never becomes healthy. Manual rollback: `bin/rollback.sh` (swaps `current` and `previous`; migrations are forward-only, so if the new version changed the schema in a way the old one cannot read, also `bin/restore-db.sh --replace` the pre-upgrade backup).

### First start of a new image, expected downtime, and how the health wait works

The app unit runs with `UserNS=keep-id`, so the first time podman starts a given image it remaps (chown-copies) the ~2.7 GB image for that user namespace. On a loaded host this took about 4 minutes (observed on VM 206 after upgrading to `945b0cae`: container shown as `Created (starting)`, load ~9), which is longer than the old fixed 3-minute health wait. Two things now keep that from looking like a failure:

- **Warm-up (before downtime).** After the build and before the old app is stopped, `upgrade.sh` runs `podman create --userns=keep-id` for the new image (then removes that throwaway container, `compass-lan-test-warmup`), which does the remap while the old version still serves. Expected downtime is then only the restart itself. The warm-up is best effort: if it fails, upgrade continues and the restart pays the old cost. Its duration is printed (`== warm-up done in Ns`) so you can tell whether it helped.
- **Two-clock health wait (`bin/wait-healthy.sh`).** While the container is `absent`/`created`/`configured`/`initialized` and the unit is still starting, the script reports `preparing` and waits up to 15 minutes (`PREP_TIMEOUT`, the unit's `TimeoutStartSec`) without spending the health budget. Once the container is running (or has exited), the app must answer `/api/health` within 3 minutes (`HEALTH_TIMEOUT`).

**What still rolls back automatically:** the unit goes `failed` (immediately), the container runs or crash-loops but `/api/health` does not answer within 3 minutes, or image preparation is still unfinished after 15 minutes. Rollback is `bin/rollback.sh` as before (swap `current`/`previous`, restart, `health.sh`); the previous image was already prepared by its earlier run, so it normally restarts in seconds. Migrations are only applied after a healthy wait, so a rolled-back upgrade has not migrated. A slow first start that ends healthy is not a failure; if the wait prints `preparing` for several minutes, check `uptime` and `podman ps -a` rather than interrupting `upgrade.sh`.

Updating the golden images after changing agent dependencies: `bin/rebuild-golden.sh rebuild` (needs >= 6 GB free; rebuilds both `standard` and layered `developer` (`?class=developer`) snapshots in order so `DEVELOPER` agents never run on a stale base; pass `standard` or `developer` to target one class). On the Docker/Podman provider, stopped conversation containers whose `snapshotId` tag differs from the resolved golden snapshot are recreated automatically on their next turn.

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

## Move to a new VM and retire the old host

1. Create the VM (see `VM-SPEC.md`) and make sure you can ssh to it. 2. From a machine that can ssh to both hosts: `SRC=<user>@<old-host> DST=<user>@<vm-ip> deploy/selfhost/migrate-to-vm.sh --dry-run`, then the same without `--dry-run`.
It installs rootless Podman and the same units on the VM, copies the secrets files (mode 600, hash-compared, never printed), **copies** the pinned app image and the sandbox images with `podman save | load` (byte-identical to what was already verified; no source tree, build toolchain or registry token needed on the VM), restores a fresh `pg_dump`, compares row counts for every table on both sides, starts the app, runs the health check, a restart test (app unit, sandbox service, `kill -9`), and two real agent turns (a plain reply and a Compass tool call). The source host is only ever read from. On any failure it stops what it started on the VM and confirms the source is still healthy.
`migrate-to-vm.sh --data-only` repeats just the database copy (do it right before switching people over, after stopping the source app yourself so no more writes happen). People sign in again on the new host (cookies are per host).
**Retire the old host only after the new one has passed sign-in plus a real agent turn and you have approved.** Before removing anything, keep a final full dump of the old database on the new host (outside the rotated `backups/` files), restore-check it with `bin/restore-db.sh --verify <file>`, compare row counts, and remove only this stack's own containers, volumes, images, units and directory on the old host (never other projects' containers or images; `podman system prune -a` is off limits on a shared host).

## Tailscale access (optional)

Join the host to your tailnet by approving a login link (no auth key, no Tailscale SSH, no subnet routes, no exit node), then publish the app **on the tailnet only** with a real HTTPS certificate: `sudo tailscale serve --bg --https=443 http://127.0.0.1:3180`. **Do not use Funnel** (the sign-in is a shared code meant for private networks; `sudo tailscale funnel status` must say "tailnet only").

Set `NEXT_PUBLIC_APP_URL` and `AUTH_URL` in `app.conf.env` to `https://<name>.<tailnet>.ts.net`, keep the previous file as `app.conf.env.pre-tailscale`, and restart the app unit. The session cookie is then Secure, so **sign-in only sticks on that https name**; the plain LAN address still serves `/login` and `/api/health` (health checks and scripts), but a browser sign-in there cannot persist. `bin/e2e-turn.sh` uses the https name from `app.conf.env`. The agent sandbox still calls back over `http://host.containers.internal:3180` (`AGENT_SANDBOX_DOCKER_APP_URL`).

Checks: `tailscale status`, `sudo tailscale serve status`, `curl -s https://<name>.<tailnet>.ts.net/api/health`. tailscaled starts at boot and the serve configuration persists. Reaching it from a device needs that device on the tailnet. A host running Tailscale in userspace-networking mode has no system route to the tailnet; use `tailscale nc` for raw access.

**Remove Tailscale / go back to the plain LAN URL:**
```
sudo tailscale serve --https=443 off
cp ~/compass-lan-test/app.conf.env.pre-tailscale ~/compass-lan-test/app.conf.env     # URLs back to http://<host-ip>:3180
systemctl --user restart compass-lan-test-app
sudo tailscale logout && sudo apt-get remove -y tailscale
```
Then delete the machine in the Tailscale admin console (the scripts do not do that). People sign in again after either change. `migrate-to-vm.sh` (full run) rewrites the URLs to `DST_URL`; with Tailscale on, pass `DST_URL=https://<name>.<tailnet>.ts.net` or use `--data-only`, which leaves `app.conf.env` alone.

## Pointing a host at a newer `main`

The build tree is a checkout of `main` (this directory is part of it). Before upgrading:

1. **Back up and note the state:** `bin/health.sh`; `bin/backup-db.sh` and copy the dump off the host; `bin/migrate.sh status` and write down the pending list. **Do not apply migrations blindly:** `upgrade.sh` runs `migrate.sh apply` with `{}`, which applies every pending *non-explicit* migration that the new source has gained; explicit-only migrations stay pending until you run them by name. Review the names first; if any should not run yet, run the upgrade steps by hand and skip `apply`.
2. **Sync and build:** `git archive <main sha> | ssh <user>@<host> 'cd ~/compass-lan-test/src && tar -x --overwrite -f -'`, then `bin/upgrade.sh <full main sha>` (needs >= 8 GB free, warns below 15 GB; on an 8 GiB VM the Next build is slow but works with swap). It tags the image by sha, sets `previous` to the current one, pins it (`bin/pin-previous.sh`), restarts, waits for health and **rolls back by itself** if it never becomes healthy. After health and migrations succeed, it prunes superseded `localhost/compass-lan-test:<sha>` images and dangling build layers (`podman image prune -f`, never `-a`, preserving `:current`, `:previous`/rollback pin, in-use containers, and non-Compass images; set `SKIP_PRUNE=1` to skip). If `~/compass-lan-test/bin` predates this behaviour, run `bin/install.sh` (it only copies files) or copy `upgrade.sh` and `wait-healthy.sh` over first; `upgrade.sh` falls back to the `wait-healthy.sh` in `src/` when the host copy is missing.
3. **Verify:** `bin/health.sh`; the app's `/api/health` and `/login` on its real URL; `bin/e2e-turn.sh` (plain reply) and `bin/e2e-turn.sh --expect opportunit "<a prompt that calls list_opportunities>"` (`e2e-turn.sh` archives the test conversation via the app API and removes its labeled sandbox container on exit, including on failure; pass `--keep` to keep both for debugging); restart the app and the sandbox service; `bin/rebuild-golden.sh status` (rebuild only if it says stale; needs >= 6 GB free).
4. **Rollback:** `bin/rollback.sh` swaps `current` and `previous` and restarts. If a migration ran that the old build cannot read, also `bin/restore-db.sh --replace <pre-upgrade dump>`.

## Auto-upgrade from GHCR

GitHub Actions (`.github/workflows/publish-selfhost-image.yml`) builds and pushes `ghcr.io/rbcodelabs/compass:main` and `:sha-<sha12>` (linux/amd64, pinned by digest) only after `UI system`, `Integration tests`, and `Secret scan` all succeed on `main` (or via manual `workflow_dispatch`).

**One-time host setup:**
1. Refresh host scripts and units: run `deploy/selfhost/homelab/bin/install.sh` (installs `bin/auto-upgrade.sh`, `sandbox-client/`, `state/`, and `compass-auto-upgrade.{service,timer}`).
2. **Registry auth:** `rbcodelabs/compass` is public, so no GHCR read token is needed while the GHCR package visibility is public. If the package is kept private, retrieve a read-only `read:packages` token via 1Password / the `request_secret` flow and run `podman login ghcr.io -u <github-username>` on the host (never commit tokens to the repo, logs, or run notes).
3. Bootstrap the first digest-pinned image manually so the running image carries the migration/env fingerprint labels: `bin/upgrade.sh --image ghcr.io/rbcodelabs/compass:main`.
4. Enable the 15-minute polling timer:
   ```
   systemctl --user enable --now compass-auto-upgrade.timer
   ```

**Guardrails & operations:**
- **Single-flight & backoff:** `auto-upgrade.sh` holds an `flock` on `~/compass-lan-test/state/auto-upgrade.lock` and records failed SHAs in `state/last-failed-sha` so a broken image will not retry-loop (remove that file to retry the same SHA).
- **Active agent turns:** Defers to the next tick if any sandbox container is running in `~/compass-lan-test/sbx/root`.
- **Disk & backups:** Enforces the `>= 8 GB` free-disk preflight before pulling/upgrading, always runs `bin/backup-db.sh` (`pg_dump`) first, keeps `:previous` pinned (`pin-previous.sh`), auto-rolls back via `wait-healthy.sh`, and never rebuilds the agent golden image automatically.
- **Pause on migrations or new required env vars:** If `prisma/migrations` changed since the running image or a required env key is missing from `app.conf.env` / `app.env` / `secrets.env`, `auto-upgrade.sh` **pauses** (writes `~/compass-lan-test/state/paused-upgrade.txt`, logs loudly, and optionally invokes `COMPASS_NOTIFY_CMD` from `~/compass-lan-test/auto-upgrade.env`) instead of auto-applying migrations. Review the diff and run the printed `bin/upgrade.sh --image <digest>` command manually.
- **Logs / pause / revert:** `journalctl --user -u compass-auto-upgrade -f`; stop with `systemctl --user disable --now compass-auto-upgrade.timer`; roll back with `bin/rollback.sh`.

## Troubleshooting

- Agent turn fails with HTTP `503` (`SANDBOX_IMAGE_MISSING`, naming the missing image tag): the golden/base image tag is missing on the sandbox container host (for example on runner VM 207 if the base image was rebuilt via `bin/enable-agents.sh` without `CONTAINER_HOST` pointing at the tunnel socket). Run `bin/rebuild-golden.sh rebuild` on the homelab host.
- Agent turn fails with `Agent request could not start` and the app log says `Capability pack artifact not found`: the artifacts directory is missing or empty (see Layout). Check the `/tmp/compass-artifacts` mount in the app unit, then reinstall the pack from the capability-pack settings.
- Chat turn fails immediately with `401 OAuth access token is invalid`: the token is rejected; run `claude setup-token` again and `bin/enable-agents.sh`.
- Chat spins with no events: the sandbox cannot reach the app. Check `AGENT_SANDBOX_DOCKER_APP_URL` (rootless Podman cannot reach the host's own LAN IP; `http://host.containers.internal:3180` works).
- `ENOSPC` or low-disk warning (`health.sh` warns `<8G`, fails `<3G`; `upgrade.sh` gates at `8G`, warns `<15G`; `rebuild-golden.sh` gates at `6G`): remove superseded `localhost/compass-lan-test:<sha>` images (keeping `:current` and `:previous`), run `podman image prune -f` (only touches dangling images; never `podman system prune -a` on a shared host), and review old `~/compass-lan-test/src.pre-*` copies or exited sandbox containers in `~/compass-lan-test/sbx/root`. For database dumps, `bin/backup-db.sh` keeps the newest `KEEP=14` dumps; list `~/compass-lan-test/backups` before adjusting `KEEP=<N>` (never delete backups automatically without reviewing).
- After a reboot nothing is running: `loginctl show-user $USER -p Linger` must say `yes`; `systemctl --user status compass-lan-test-app`.

## ACP Harnesses (Gemini Antigravity & OpenCode ACP)

ACP harnesses run only on the Docker/Podman sandbox provider (`AGENT_SANDBOX_PROVIDER=docker`). Credentials stay in `~/compass-lan-test/harness-auth` (mode `700`, files mode `600`), mounted at `/var/lib/compass-harness-auth` — never baked into images.

1. **Build the sandbox base image with `agy` baked in (pinned version):**
   ```bash
   podman build --build-arg INSTALL_AGY=1 -t localhost/compass-agent-base:latest deploy/agent-sandbox
   ```
   Then rebuild the golden snapshot (`bin/rebuild-golden.sh rebuild`) so `@agentclientprotocol/sdk` and the updated base image are live.
2. **Authenticate subscription credentials:**
   ```bash
   bin/auth-harness.sh antigravity          # interactive login (or --import /path/to/antigravity-oauth-token)
   bin/auth-harness.sh opencode-acp         # optional subscription auth.json (falls back to AI_GATEWAY_API_KEY)
   bin/auth-harness.sh status
   ```
3. **Enable in `app.conf.env`:** set `AGENT_HARNESS=antigravity` (or `opencode-acp`) and `AGENT_HARNESS_AUTH_DIR=/var/lib/compass-harness-auth`, then restart `compass-lan-test-app`.
4. **Expired tokens:** If chat reports `AUTH_REQUIRED`, re-run `bin/auth-harness.sh antigravity` (or `opencode-acp`). Refreshed OAuth tokens are synced back atomically at the end of each turn.

## UI registry / design system page (optional)

`/ui` (`app/ui/page.tsx`) returns 404 in production builds unless `COMPASS_UI_REGISTRY=1` is set in `~/compass-lan-test/app.conf.env` (homelab/tailnet only; never set in Vercel production).

- **Enable:** back up `~/compass-lan-test/app.conf.env`, append `COMPASS_UI_REGISTRY=1`, and run `systemctl --user restart compass-lan-test-app` followed by `bin/wait-healthy.sh` and `bin/health.sh`.
- **Upgrades:** neither `bin/upgrade.sh` nor `compass-auto-upgrade.timer` (`bin/auto-upgrade.sh`) edits `app.conf.env`, so the flag persists across upgrades.
- **Revert:** remove the `COMPASS_UI_REGISTRY=1` line (or restore the backup) and run `systemctl --user restart compass-lan-test-app`.
