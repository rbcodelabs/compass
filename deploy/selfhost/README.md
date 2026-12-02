# Self-hosting Compass (Phase 1)

Compass app + Postgres 16 + Caddy via Docker Compose on one VM (spec: [VM-SPEC.md](VM-SPEC.md)).
**Agents are disabled** (`COMPASS_AGENTS_ENABLED=0`): the in-app agent currently needs `@vercel/sandbox`; a Docker sandbox provider is Phase 2.
No secrets live in this directory; they exist only in `.env` on the VM (gitignored, mode 600).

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

Production mode has no dev login. Auth is Resend magic link plus passkeys (passkeys need HTTPS). For the first sign-in you need `AUTH_RESEND_KEY` and a sender on a domain verified in Resend. Once signed in, add a passkey in your profile. (Open decision: if you would rather not use Resend, a small auth change is needed; ask before assuming.)

## Update

```sh
git pull && docker compose build && docker compose up -d && ./migrate.sh apply
```
Take a backup first. Migrations are forward-only; no down path.

## Backups

`./backup.sh` writes `pg_dump -Fc` files to `/srv/compass/backups` (14 days). Schedule: `0 3 * * * /srv/compass/src/deploy/selfhost/backup.sh`. Restore: `docker compose exec -T db pg_restore -U compass -d compass --clean < file.dump`. Also snapshot the VM in Proxmox before upgrades.

## Not included yet

- Agent runs, background sweeper (`/api/cron/agent-run-sweeper`; will be a systemd timer using `CRON_SECRET`), Vercel Blob features (artifacts, agent sessions, research uploads) need Phase 2 work or stay disabled.
- Google sign-in and Drive connector (Vercel Connect).

## Verified

Static checks only (shell syntax). The image build and stack have **not** been run: no Docker on the authoring host. First run on the VM is the real test; expect to fix env gaps from the app's startup errors.
