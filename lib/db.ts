import { Prisma, PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { getActiveSchema } from "./schema";
import { getPoolerMode, getRuntimeDatabaseUrl } from "./db-url";
import { injectUpdatedAtExtension } from "./prisma-updated-at";
import { getManagedPilotContext } from "./preview-automation/managed-context";
import { retryReadsExtension } from "./db-retry";

declare global {
  var __prisma: AppPrismaClient | undefined;
}

export function getDatabaseUser(): string {
  if (getManagedPilotContext()) return process.env.PGUSER ?? "admin";
  return process.env.PREVIEW_AUTOMATION_ENABLED === "1" ? `${getActiveSchema()}_runtime` : process.env.PGUSER ?? "admin";
}

/**
 * Pool options for the plain-Postgres (`DATABASE_URL` / `POSTGRES_URL`) path.
 *
 * `pg` defaults to 10 connections per Pool, and every serverless instance owns
 * its own Pool.
 *
 * Session-mode pooler (port 5432, pool_size 15 on Supabase Free): every client
 * connection pins a backend slot, so a handful of instances exhausts it and
 * requests fail with EMAXCONNSESSION. Keep the cap at 3.
 *
 * Transaction-mode pooler (port 6543): a backend slot is held only while a
 * transaction runs; the limit that matters is the much larger client-connection
 * limit. A per-instance cap of 5 absorbs parallel queries within one request.
 *
 * Idle connections are recycled quickly in both modes. `DATABASE_POOL_MAX`
 * overrides the cap.
 */
export function getPlainPoolOptions(
  connectionString: string,
  env: Record<string, string | undefined>,
): { connectionString: string; max: number; idleTimeoutMillis: number } {
  const requested = Number(env.DATABASE_POOL_MAX?.trim() || Number.NaN);
  const defaultMax = getPoolerMode(connectionString, env) === "transaction" ? 5 : 3;
  const max = Number.isInteger(requested) && requested > 0 ? requested : defaultMax;
  return { connectionString, max, idleTimeoutMillis: 10_000 };
}

/**
 * Resilience settings for the Aurora DSQL pool. Each is overridable by env var.
 *
 *  - connectionTimeoutMillis: `pg` waits forever by default, so a stalled
 *    connect hung the request (e.g. a page's `generateMetadata`) until the OS
 *    gave up with ETIMEDOUT.
 *  - maxLifetimeSeconds: DSQL cuts connections at about 60 minutes. Recycling
 *    at 50 means a pooled connection is never reused after the cut.
 *  - query_timeout: a pooled connection that was dropped silently (no FIN) hangs
 *    on the *query*, not on connect, and neither setting above covers it.
 *  - keepAlive: lets the OS notice idle drops by a NAT gateway or load balancer.
 */
export function getDsqlPoolOptions(env: Record<string, string | undefined>): {
  max: number;
  connectionTimeoutMillis: number;
  maxLifetimeSeconds: number;
  query_timeout: number;
  keepAlive: true;
  keepAliveInitialDelayMillis: number;
} {
  const positiveInt = (name: string, fallback: number): number => {
    const value = Number(env[name]?.trim() || Number.NaN);
    return Number.isInteger(value) && value > 0 ? value : fallback;
  };
  return {
    max: positiveInt("DSQL_POOL_MAX", 20),
    connectionTimeoutMillis: positiveInt("DSQL_CONNECT_TIMEOUT_MS", 10_000),
    maxLifetimeSeconds: positiveInt("DSQL_MAX_LIFETIME_SECONDS", 3000),
    query_timeout: positiveInt("DSQL_QUERY_TIMEOUT_MS", 30_000),
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  };
}

/**
 * Creates the underlying, unextended PrismaClient.
 *
 * Local dev: if DATABASE_URL is set, connects via plain pg (no DSQL/OIDC).
 * Vercel (preview/prod): uses Aurora DSQL with OIDC token exchange.
 *
 * Prefer `createPrismaClient()` — this returns a client WITHOUT the
 * `updatedAt` injection extension and should only be used where that is
 * explicitly desired (e.g. testing the extension itself).
 */
export function createBasePrismaClient(): PrismaClient {
  const schema = getActiveSchema();
  const automationPreview = process.env.PREVIEW_AUTOMATION_ENABLED === "1";
  if (automationPreview && process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is forbidden in automation previews");
  }

  // ── Plain Postgres path (local dev, Supabase, any DATABASE_URL) ──────────
  // Transaction-pooler safe: PrismaPg applies `schema` as schema-qualified table
  // names in each generated statement (no session-level search_path), statements
  // are unnamed (no server-side prepared statements), and interactive
  // transactions pin one connection for their whole BEGIN..COMMIT.
  const runtimeUrl = getRuntimeDatabaseUrl(process.env);
  if (runtimeUrl) {
    const pool = new Pool(getPlainPoolOptions(runtimeUrl, process.env));
    // On Vercel, let the platform close idle connections before an instance
    // is suspended so they don't linger against a small pooler limit.
    if (process.env.VERCEL) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require("@vercel/functions").attachDatabasePool(pool);
    }
    const adapter = new PrismaPg(pool, { schema });
    return new PrismaClient<Prisma.PrismaClientOptions>({ adapter });
  }

  // ── Vercel / Aurora DSQL path ─────────────────────────────────────────────
  const host = process.env.PGHOST;
  if (!host) {
    throw new Error(
      "Neither DATABASE_URL (or POSTGRES_URL) nor PGHOST is set. " +
        "For local dev set DATABASE_URL; for Vercel set PGHOST + AWS credentials."
    );
  }

  // Lazy-import Vercel/AWS deps so they never break local builds
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DsqlSigner } = require("@aws-sdk/dsql-signer");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { awsCredentialsProvider } = require("@vercel/functions/oidc");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { attachDatabasePool } = require("@vercel/functions");

  const signer = new DsqlSigner({
    credentials: awsCredentialsProvider({
      roleArn: process.env.AWS_ROLE_ARN!,
      clientConfig: { region: process.env.AWS_REGION },
    }),
    region: process.env.AWS_REGION!,
    hostname: host,
    expiresIn: 900,
  });

  const pool = new Pool({
    host,
    user: getDatabaseUser(),
    database: process.env.PGDATABASE ?? "postgres",
    password: () => automationPreview && !getManagedPilotContext() ? signer.getDbConnectAuthToken() : signer.getDbConnectAdminAuthToken(),
    port: 5432,
    ssl: true,
    ...getDsqlPoolOptions(process.env),
  });

  attachDatabasePool(pool);

  const adapter = new PrismaPg(pool, { schema });
  return new PrismaClient<Prisma.PrismaClientOptions>({ adapter });
}

/**
 * Creates a PrismaClient with the `updatedAt` injection extension applied.
 * This is what the application should use everywhere.
 */
export function createPrismaClient() {
  const extended = createBasePrismaClient().$extends(injectUpdatedAtExtension);
  // retryReadsExtension only wraps query execution; it adds no model or client
  // surface. Keep the previous client type so this extra $extends layer does
  // not re-expand every model type across the project (it pushed a default-heap
  // `tsc --noEmit` out of memory).
  //
  // DSQL only: the retry exists for DSQL's dropped/stalled connections. Plain
  // Postgres (DATABASE_URL / POSTGRES_URL) keeps its previous behavior.
  // Deliberately keyed on getRuntimeDatabaseUrl, not usesPlainPostgres():
  // the latter follows the migration URL, so it can disagree with the pool
  // createBasePrismaClient actually built from the runtime URL.
  if (getRuntimeDatabaseUrl(process.env)) return extended;
  return extended.$extends(retryReadsExtension) as unknown as typeof extended;
}

/** The application's PrismaClient type, including client extensions. */
export type AppPrismaClient = ReturnType<typeof createPrismaClient>;

/**
 * The client handed to an interactive `$transaction(async (tx) => ...)`
 * callback on an {@link AppPrismaClient} — the extended equivalent of
 * `Prisma.TransactionClient`.
 *
 * Derived from the client's own `$transaction` signature rather than by
 * re-listing Prisma's internal deny list (`$on`/`$use`/`$extends`/...) by hand,
 * so it cannot drift as the extension set changes.
 */
type InteractiveTransaction = Extract<
  Parameters<AppPrismaClient["$transaction"]>[0],
  (...args: never[]) => unknown
>;
export type AppTransactionClient = Parameters<InteractiveTransaction>[0];

let _prisma: AppPrismaClient | undefined;

/** Returns the singleton PrismaClient, creating it on first call. */
export default function getPrisma(): AppPrismaClient {
  if (global.__prisma) return global.__prisma;
  if (!_prisma) {
    _prisma = createPrismaClient();
    if (process.env.NODE_ENV !== "production") global.__prisma = _prisma;
  }
  return _prisma;
}
