# Self-hosting Compass

Two ways to run Compass off Vercel, both for a single operator on a private network:

1. **Docker Compose + Caddy** (this page): app + Postgres 16 + Caddy on one VM (see [VM-SPEC.md](VM-SPEC.md)), **agents disabled** (`COMPASS_AGENTS_ENABLED=0`).
2. **Rootless Podman, systemd user units, agents enabled** with the Podman/Docker sandbox provider: [homelab/RUNBOOK.md](homelab/RUNBOOK.md) (install, backup and restore, upgrade and rollback, Tailscale access, moving to a new VM with `migrate-to-vm.sh`).

No secrets live in this directory; they exist only in `.env` (or the mode-600 env files) on the host, never in git.

## Deploy

```sh
git clone https://github.com/rbcodelabs/compass.git /srv/compass/src && cd /srv/compass/src/deploy/selfhost
cp env.example .env && chmod 600 .env     # fill every empty value; generate secrets with: openssl rand -base64 32
docker compose build && docker compose up -d
./migrate.sh apply && ./migrate.sh status
```

Open `https://$COMPASS_HOST`. With `tls internal`, trust Caddy's root once per client:
`docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./caddy-root.crt`.

## Sign-in

Self-hosted sign-in uses the opt-in LAN mode (`COMPASS_LAN_SIGNIN=1`), so no Resend or mail service is needed:

1. In `.env` set `COMPASS_LAN_SIGNIN=1`, a 20+ character `COMPASS_LAN_SIGNIN_CODE`, and `COMPASS_LAN_SIGNIN_EMAILS` (the exact addresses allowed in; there is no open registration). `NEXT_PUBLIC_APP_URL` must be a private host (`*.lan`, RFC 1918 IP, `*.ts.net`, localhost).
2. Open `https://$COMPASS_HOST/login`, enter an allowlisted email and the access code. The first sign-in creates the user; it then follows the normal onboarding.
3. Sessions last 30 days. Five failed attempts per client per 10 minutes locks that client out for the rest of the window. Rotate the code by editing `.env` and `docker compose up -d app`; existing sessions stay valid until they expire (delete rows from `compass.sessions` to force sign-out).

Safety: the mode is off unless the flag is exactly `1`, and the app refuses to boot with the flag set if any Vercel variable, `COMPASS_ENV=preview`, a public app URL, a short code or an empty allowlist is present. It also 404s requests whose Host is not private. This path lives in `lib/lan-signin.ts` and is separate from magic link; magic link is hidden unless `AUTH_RESEND_KEY` is set. Do not expose the VM to the internet with this enabled; a shared code is LAN-grade.

The LAN sign-in is part of `main` (`lib/lan-signin.ts`); build from `main`.

## Update

```sh
git pull && docker compose build && docker compose up -d && ./migrate.sh apply
```
Take a backup first. Migrations are forward-only; no down path.

## Backups

`./backup.sh` writes `pg_dump -Fc` files to `/srv/compass/backups` (14 days). Schedule: `0 3 * * * /srv/compass/src/deploy/selfhost/backup.sh`. Restore: `docker compose exec -T db pg_restore -U compass -d compass --clean < file.dump`. Also snapshot the VM in Proxmox before upgrades.

## Agent runs in containers (Phase 2, opt-in)

Set `AGENT_SANDBOX_PROVIDER=docker` to run agent turns in local containers (code: `lib/sandbox-provider-docker.ts`). Setup is in `docs/content/27-agent-runs.md`; the base image is `deploy/agent-sandbox/Dockerfile`.

> **Warning: single operator, private network only.**
> - Containers **share the host kernel**; this is not the isolation of a microVM.
> - The app needs the container runtime. **Giving the app container the Docker socket (or `DOCKER_HOST`) is root-equivalent on this VM.** Anything that can make the app run code can take over the host.
> - Do not enable it for a deployment that serves other users, or one reachable from the internet.

**Egress is fail-closed.** Agent runs request a hostname allowlist, which Docker cannot enforce, so the provider **refuses to boot** (`DockerEgressUnenforceableError`) until you set `AGENT_SANDBOX_DOCKER_EGRESS=unrestricted`. Setting it is a deliberate decision that agents on this host may reach any destination the VM can reach (including your LAN); the app logs a warning once. Leave it unset until you have accepted that.

## Homelab (rootless Podman) variant

A homelab instance can instead run from rootless Podman systemd user units with the Podman agent sandbox; see `homelab/RUNBOOK.md` (install, backup/restore, upgrade/rollback, Tailscale access, logs).

## Not included yet

- With the Compose layout: agent runs (use the Podman variant), the background sweeper (`/api/cron/agent-run-sweeper`; would be a systemd timer using `CRON_SECRET`), and Vercel Blob features (artifacts, agent sessions, research uploads) stay disabled.
- Google sign-in and Drive connector (Vercel Connect).

## Verified

Static checks only (shell syntax). The image build and stack have **not** been run: no Docker on the authoring host. First run on the VM is the real test; expect to fix env gaps from the app's startup errors.
