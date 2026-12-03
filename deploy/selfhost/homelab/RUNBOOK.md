# Compass homelab instance (rootless Podman, dev-builder)

Single-operator, private-network deployment of Compass with LAN sign-in and the Podman agent sandbox. **Not for a deployment that serves other users or is reachable from the internet** (shared host kernel; the sandbox API socket is root-equivalent for this user; allowlist egress is not enforced).

| | |
|---|---|
| URL | `http://192.168.68.251:3180/login` (the host's static LAN address; if the address ever changes edit `AUTH_URL` and `NEXT_PUBLIC_APP_URL` in `app.conf.env`, then `systemctl --user restart compass-lan-test-app`; everyone is signed out) |
| Home | `~/compass-lan-test` (`$COMPASS_HOME`) |
| Runs as | user `rick`, rootless; user lingering is enabled so everything starts at boot without a login |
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

## Troubleshooting

- Chat turn fails immediately with `401 OAuth access token is invalid`: the token is rejected; run `claude setup-token` again and `bin/enable-agents.sh`.
- Chat spins with no events: the sandbox cannot reach the app. Check `AGENT_SANDBOX_DOCKER_APP_URL` (rootless Podman cannot reach the host's own LAN IP; `http://host.containers.internal:3180` works).
- `ENOSPC` during a build or golden image commit: free space (`podman image prune` only touches images nothing uses; never `podman system prune -a` on this host, which also runs other projects' containers).
- After a reboot nothing is running: `loginctl show-user rick -p Linger` must say `yes`; `systemctl --user status compass-lan-test-app`.
