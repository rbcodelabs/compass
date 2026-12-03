import type { PoolClient } from "pg"

export const AGENT_RUN_CHANNELS_MIGRATION = "132_agent_run_channels"
export const AGENT_RUN_CHANNELS_INDEX = "idx_agent_run_channels_expires"

/** column -> [data_type, nullable]. Every column except the primary key has a default or is set by the writer. */
const EXPECTED_COLUMNS: Record<string, [type: string, nullable: boolean]> = {
  run_id: ["uuid", false],
  owner_id: ["character varying", false],
  epoch: ["integer", false],
  expires_at: ["timestamp without time zone", false],
  created_at: ["timestamp without time zone", false],
  updated_at: ["timestamp without time zone", false],
}

/**
 * Postcondition run before the migration's completion receipt is written.
 *
 * The migration is `CREATE TABLE IF NOT EXISTS` plus `CREATE INDEX ASYNC IF NOT EXISTS`. On Aurora DSQL the index is built by a
 * background job, and `IF NOT EXISTS` makes a same-named object with the wrong definition (or one whose build failed) look like
 * success. This fails closed on a table with a drifted shape, a missing primary key, and an index that is absent, still building
 * or defined differently.
 */
export async function assertAgentRunChannelsMigration(client: PoolClient, schema: string) {
  const columns = await client.query<{ column_name: string; data_type: string; is_nullable: string }>(
    "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema=$1 AND table_name='agent_run_channels'",
    [schema],
  )
  const shape = new Map(columns.rows.map((column) => [column.column_name, column]))
  for (const [name, [type, nullable]] of Object.entries(EXPECTED_COLUMNS)) {
    const column = shape.get(name)
    if (!column || column.data_type !== type || column.is_nullable !== (nullable ? "YES" : "NO")) {
      throw new Error(`Migration 132 postcondition failed: agent_run_channels.${name} has drifted or is missing`)
    }
  }

  const key = await client.query<{ column_name: string }>(
    `SELECT kcu.column_name FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON kcu.constraint_name=tc.constraint_name AND kcu.table_schema=tc.table_schema AND kcu.table_name=tc.table_name
     WHERE tc.table_schema=$1 AND tc.table_name='agent_run_channels' AND tc.constraint_type='PRIMARY KEY'
     ORDER BY kcu.ordinal_position`,
    [schema],
  )
  if (key.rows.length !== 1 || key.rows[0].column_name !== "run_id") {
    throw new Error("Migration 132 postcondition failed: agent_run_channels requires a primary key on run_id")
  }

  const index = await client.query<{
    valid: boolean
    ready: boolean
    unique: boolean
    table_name: string
    column_count: number
    columns: string[]
    predicate: string | null
    expression: string | null
  }>(
    `SELECT i.indisvalid AS valid,i.indisready AS ready,i.indisunique AS unique,t.relname AS table_name,i.indnatts AS column_count,
    ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(attnum,position)
      JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum WHERE k.position<=i.indnkeyatts ORDER BY k.position) AS columns,
    pg_get_expr(i.indpred,i.indrelid) AS predicate,pg_get_expr(i.indexprs,i.indrelid) AS expression
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2`,
    [schema, AGENT_RUN_CHANNELS_INDEX],
  )
  const row = index.rows[0]
  if (index.rows.length !== 1) {
    throw new Error(`Migration 132 postcondition failed: index ${AGENT_RUN_CHANNELS_INDEX} is missing`)
  }
  if (!row.valid || !row.ready) {
    throw new Error(`Migration 132 postcondition failed: index ${AGENT_RUN_CHANNELS_INDEX} is not ready`)
  }
  if (row.unique || row.table_name !== "agent_run_channels" || row.column_count !== 1 || row.columns.join(",") !== "expires_at" || row.predicate !== null || row.expression !== null) {
    throw new Error(`Migration 132 postcondition failed: index ${AGENT_RUN_CHANNELS_INDEX} has drifted from agent_run_channels(expires_at)`)
  }
}
