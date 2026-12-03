@AGENTS.md

# Compass — Project Notes

## Architecture decisions live in Compass, not the repo

**Compass Docs is the authoritative home for Compass ADRs.** An ADR is a Doc in
the `rbcodelabs/compass` workspace with **kind `ADR`**. The kind, not the
location, is how you find ADRs: `list_docs` with `kind: "ADR"`, or the By Type
view on the Docs page. The
[**Architecture Decisions**](https://compass.rbcodelabs.com/rbcodelabs/compass/docs/1a6c874d-3eb0-4603-afc7-6b95a1722a3e)
parent doc is where they conventionally sit, but placing a new ADR under it is
optional. A decision doc with no kind (for example an older one whose title does
not start with "ADR") will not show up under ADR; if `list_docs` misses one, look
under that parent. `Products/Compass/pm-config.md` routes decisions to Compass
already: both `review_requests` and `decision_records` resolve to the
`compass_decisions` provider.

- **To record a new architecture decision:** write a Doc with `kind: "ADR"`
  (`write_doc` accepts it, or set the Type in the doc's properties); putting it as
  a child of the Architecture Decisions parent is the usual convention but not
  required. Then route it for approval with `request_decision` using
  `subjectType: "DOC"`. A Doc with no kind is still valid; it just will not
  show up under ADR.
- **Never self-certify.** Do not write `Status: Accepted` on your own record.
  Approval is an event that comes back from the provider; if it did not come
  back, the decision is not approved.
- **`docs/decisions/` holds pointer stubs only.** The 16 historical ADRs were
  migrated to Compass on 2026-09-19; the files remain as stubs solely so the
  ~85 existing references across the codebase keep resolving. **Do not add new
  files to that directory**, and do not expand a stub back into a full record.
  This has already been violated twice while the migrating PR sat unmerged
  (ADR 0015 got it right; ADR 0016 "Workspace Updates" and the ADR 0017 draft
  did not, and were fixed after the fact) — this line existing in `main` is
  the fix, so trust it over any full ADR file you find in the directory.

## Secrets

- **`MIGRATION_SECRET`** (gates `/api/admin/migrate`, the admin DDL-execution endpoint): stored in **1Password** under **"Compass Prod MIGRATION_SECRET"**.
  - `checkAuth()` in the migrate route rejects an empty secret, so if the endpoint 401s unexpectedly, check `vercel env ls production` — the var can silently resolve to an empty string even when it *looks* set.
  - To fix: `vercel env rm MIGRATION_SECRET production` then `vercel env add MIGRATION_SECRET production` (paste the 1Password value, no trailing newline), then **redeploy** — env var changes don't take effect until a fresh deployment.
  - Verify the new value actually stuck by hitting the live endpoint (GET status query) with it — don't trust `vercel env pull`/`env ls` display alone.

- **`REPAIR_SECRET`** (gates `/api/admin/repair-workspace-memberships`, the one-time membership-backfill endpoint): stored in **1Password** under **"Compass Prod REPAIR_SECRET"**.
  - Same trust boundary and same rotate-and-lose-it risk as `MIGRATION_SECRET` — it's a Vercel "sensitive" var, write-only once set.
  - To rotate: `vercel env rm REPAIR_SECRET production` then `vercel env add REPAIR_SECRET production` (paste the 1Password value, no trailing newline), then **redeploy**.
  - Verify without mutating real data: `POST` with a garbage `orgSlug` (e.g. `__verify-probe__`) — a correct secret returns `404 "No org found with slug ..."`; a wrong/stale secret returns `401 Unauthorized`.

- **`COMPASS_VERCEL_BYPASS_SECRET`** — Vercel Deployment Protection bypass for this project's `*.vercel.app` preview and production URLs. **Read it from the agent-harness env var; do not go looking for it in 1Password.**
  - Pass as the header `x-vercel-protection-bypass: $COMPASS_VERCEL_BYPASS_SECRET`. Without it, preview URLs answer **302 → `vercel.com/sso-api`** and nothing else works.
  - It clears *Vercel's* SSO gate only — it is **not** app auth. NextAuth login is still required for any authenticated page.
  - Unlike the secrets above, this one is not consumed by the app at runtime, so there is nothing to redeploy after changing it.

- **`PLATFORM_ADMIN_EMAILS`** (comma-separated, case-insensitive; not a secret, but an access allowlist): emails of signed-in users who may open **Settings → Agent snapshot** (`/settings/admin/agent-snapshot`) to view and rebuild the in-app agent's golden Vercel Sandbox snapshot. Unset or empty authorizes nobody. The page calls the session-gated `/api/admin/agent-snapshot`; the `x-migration-secret` route `/api/admin/rebuild-agent-snapshot` is unchanged and still the server-to-server path. Both share `lib/agent-snapshot-admin.ts`. Changing the var needs a redeploy.

**Standing rule for any secret in this project:** the moment you rotate a value in Vercel, save it to 1Password *before* doing anything else with it (before testing, before moving to the next step) — a dropped connection or a session that dies mid-task should never mean losing the value again. If a saved 1Password copy no longer matches what's live in Vercel (write-only vars can't be read back to confirm), treat it as an incident: rotate fresh, save immediately, redeploy, and verify live — don't assume the stale copy might still work.

### Reading a secret: the only correct order

This ordering is about the **app-consumed** secrets above (`MIGRATION_SECRET`, `REPAIR_SECRET`). It does **not** apply to `COMPASS_VERCEL_BYPASS_SECRET`, which is read straight from the harness env var — see its entry above.

Vercel env values are **write-only**. `vercel env pull` and `vercel env ls` will happily return a var as present-but-blank, and that tells you **nothing** about the value the running deployment actually has.

1. **1Password is the system of record. Look there FIRST.** `op item list | grep -i compass` — the items are named `Compass Prod MIGRATION_SECRET`, `Compass Preview MIGRATION_SECRET`, `Compass Prod REPAIR_SECRET`, etc. There is a **preview** secret as well as a prod one; don't assume only prod exists.
2. **Agent-harness env vars (`COMPASS_*_MIGRATION_SECRET`) are a convenience cache, not the source of truth.** They go stale. If one 401s, the harness value is wrong — that is the *likely* explanation, not an infrastructure fault.
3. **Verify a secret only by using it against the live endpoint** (authenticated `GET /api/admin/migrate`). Never by comparing pulled values or hashes.
4. **Never propose rotating a secret until you have confirmed 1Password does not already hold a working value.** Rotation is destructive and needs a redeploy; it is close to never the right first move.

**Forbidden inference — this has already cost a session:** a blank/0-char value from `vercel env pull` is **not** evidence that the deployment's var is empty, and therefore **not** an explanation for a `401`. Concluding "the var is an empty string, so `checkAuth()` rejects everything" from pulled output is a fabricated diagnosis. The real cause of a `401` is almost always that *you* sent the wrong value. Go to 1Password and retry before theorising about infrastructure, and never propose an env-var rotation or a redeploy on the strength of a pulled blank.

Related: when checking whether a migration is applied, compare **exact names**, never substrings. `"051" in name` matches `051_pm_agent_handoff` as readily as `051_decision_task_bridge`. Note also that duplicate leading numbers are normal and accepted here (`main` carries two `049_*` migrations) because the runner keys on the exact name — a collision is not a bug to "fix", and branch previews share one `compass_preview` schema, so its applied list routinely contains migrations from branches other than yours.

## Preview login — authenticated smoke tests on a preview

Previews expose `/preview-login` (owner/viewer personas on the `preview-sample/workspace` sample workspace). In the agent harness the access code is `COMPASS_PREVIEW_LOGIN_ACCESS_CODE`; do not report the authenticated UI as unverifiable on a preview.

```bash
curl -s -c jar -b jar -X POST "$PREVIEW/api/preview-login/start" \
  -H "x-vercel-protection-bypass: $COMPASS_VERCEL_BYPASS_SECRET" -H "Content-Type: application/json" \
  -d "{\"code\":\"$COMPASS_PREVIEW_LOGIN_ACCESS_CODE\",\"persona\":\"owner\"}"
```

Then reuse the cookie jar (or a Playwright `request.post` + `newPage()` in the same context) for `/preview-sample/workspace/...`. Never print the code.

## Preview login — authenticated smoke tests on a preview

Previews expose `/preview-login` (owner/viewer personas on the
`preview-sample/workspace` sample workspace). In the agent harness the access
code is `COMPASS_PREVIEW_LOGIN_ACCESS_CODE`. Do not report the authenticated UI
as unverifiable on a preview — sign in:

```bash
curl -s -c jar -b jar -X POST "$PREVIEW/api/preview-login/start" \
  -H "x-vercel-protection-bypass: $COMPASS_VERCEL_BYPASS_SECRET" \
  -H "Content-Type: application/json" \
  -d "{\"code\":\"$COMPASS_PREVIEW_LOGIN_ACCESS_CODE\",\"persona\":\"owner\"}"
```

Then reuse the cookie jar (or a Playwright `request.post` + `newPage()` in the
same context) for `/preview-sample/workspace/...`. Never print the code.

## Production data migrations

Production schema and data maintenance runs through the registered migrations in `lib/migrations/runner.ts` and the authenticated `/api/admin/migrate` endpoint. Compass supports two database backends, selected by environment: `DATABASE_URL` (or `POSTGRES_URL`) set means plain Postgres (Supabase for the rbcodelabs production deployment); otherwise `PGHOST` plus AWS/OIDC credentials means Aurora DSQL (still used for the work deployment). On Supabase, runtime uses `DATABASE_URL`, falling back to the Vercel integration's `POSTGRES_URL` (transaction pooler, port 6543). Migrations (`/api/admin/migrate`, Prisma CLI) use `DATABASE_MIGRATION_URL`, then `POSTGRES_URL_NON_POOLING`, then the runtime URL, and the migrate route refuses a port-6543 URL. `POSTGRES_URL_NON_POOLING` is the IPv6-only direct host and is unreachable from Vercel, so set `DATABASE_MIGRATION_URL` to the session pooler (port 5432). Use `usesPlainPostgres()` from `lib/db-url.ts`, never `process.env.DATABASE_URL` truthiness, to detect the plain-Postgres backend. Never add session-level state (`SET`, advisory locks, `LISTEN`) to runtime code. Cutover: set `DATABASE_MIGRATION_URL`, deploy, delete production `DATABASE_URL`, redeploy, verify the migrate GET; rollback by re-adding `DATABASE_URL` (5432). Check which backend a deployment uses before assuming DSQL rules (async indexes, no FKs) or plain-Postgres behavior apply. Do not run local scripts directly against a production database or use any other credential as an alternate production write path.

For a targeted migration: deploy the registered migration, use authenticated `GET /api/admin/migrate` to confirm the schema, manifest, preflight, and pending state, then `POST /api/admin/migrate` with `{"script":"<exact migration name>"}`. Do not omit `script` when unrelated migrations are pending. Afterward, repeat the status GET and perform application-level readback. A data migration must finish its postconditions before the runner records a successful receipt; reruns must be idempotent and safely resume unfinished work.

In the agent harness, retrieve the production migration credential as `COMPASS_PRODUCTION_MIGRATION_SECRET` and pass it only as the `x-migration-secret` header (for example by assigning it to `MIGRATION_SECRET` in the command environment). Never print it, persist it in a repository file, or substitute direct database credentials when it is unavailable.

## Running the dev server on a remote box (homelab dev-builder)

The generic recipe is the `proxmox-devbox` skill. These are the Compass-specific parts:

- **Database:** set `DATABASE_URL` (plain `pg`; without it `lib/db.ts` uses the Aurora DSQL/OIDC path via `PGHOST`, which is a supported backend; automation previews (`PREVIEW_AUTOMATION_ENABLED=1`) still require that path and forbid `DATABASE_URL`, and are being ported to Supabase). In development the app reads the **`compass_dev` schema, not `public`** (`lib/schema.ts`), so create the tables there: `DATABASE_URL="postgres://…/compass?schema=compass_dev" node node_modules/prisma/build/index.js db push --accept-data-loss`. Local-only; never for preview or production (those use the migration runner).
- **Env:** `.env.local` also needs `AUTH_SECRET`, `AUTH_URL` (the box's origin) and `AUTH_TRUST_HOST=true`. The repo's own `.env.local` only holds a Vercel OIDC token.
- **Node:** `engines` requires 22.x; the VM default is newer, so `fnm use 22` first.
- **Sync size:** the checkout can hold ~50 GB in `.worktrees`, `.claude`, `.pnpm-store` and `.npm-cache`. Exclude all four (plus `node_modules`, `.next`, `.git`) from any rsync, or it hangs.
- **Data:** run `npx tsx --env-file=.env.local scripts/seed-portal-demo.ts` to get a public roadmap at `/portal/demo/acme/roadmap`. It seeds no user, so authenticated pages won't work.
- **Typecheck/E2E on the box:** `pnpm typecheck` (the heap is set by `scripts/run-gate.mjs`; do not export `NODE_OPTIONS` yourself). The functional E2E defaults to `E2E_SERVER=prod` (`pnpm build:e2e && pnpm test:e2e:functional -- <spec>`, or `scripts/tq-e2e-prod-spec.mjs` on `tq`; routine 2-shard `tq` runs use `--shards 2 --out-prefix <prefix>`, and `--unflagged-assert` is only needed when changing mock-auth gating or `next.config.ts`; set `E2E_SERVER=dev` to use `pnpm dev`) and needs a local `compass_e2e` database; a throwaway `postgres:16` container on `localhost:5440` works. Start it with `podman run -d --rm ...` and tear it down with `podman rm -fv <name>` (the `-v` matters: a plain `rm -f` leaks the image's anonymous data volume, ~70 MB each).

## Portal SSO Identify — resyncing a drifted customer secret

A customer's SSO Identify integration signs JWTs with a shared secret that
Compass stores encrypted per-workspace (`Workspace.ssoSecretEncrypted`). That
raw value is shown to the customer **once**, at generation time in
Settings → Portal → SSO Identify — there's no way to look it up again later,
only regenerate.

If a customer reports `"This sign-in link is invalid, expired, or has an
invalid signature"`, and you've confirmed `SSO_SECRET_ENCRYPTION_KEY` decrypts
without throwing (i.e. it's a genuine secret mismatch, not a key/config
issue), use `POST /api/admin/portal-sso-resync` (gated by `MIGRATION_SECRET`,
same trust boundary as `/api/admin/migrate`) to force a fresh value
server-to-server without needing an interactive Settings login:

```bash
curl -s -X POST https://compass.rbcodelabs.com/api/admin/portal-sso-resync \
  -H "x-migration-secret: $MIGRATION_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"orgSlug": "rbcodelabs", "workspaceSlug": "golden-wealth"}'
```

Returns `{ "rawSecret": "..." }` — that response is the only time this value
is ever visible again. Immediately update the customer's stored copy (env
var + password manager) and redeploy their app before the response is gone.
