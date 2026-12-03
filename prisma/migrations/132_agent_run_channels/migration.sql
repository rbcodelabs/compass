-- Migration 132: ownership of the app-to-sandbox run channel.
-- Additive: one new table and one async index. Nothing existing changes, so the code can ship before this is applied
-- (with the run channel off, which is the default, nothing reads or writes it).
--
-- agent_run_channels: one row per run whose events are read over a WebSocket the app opens to the sandbox. Says which
-- app container (owner_id) currently holds the socket, the epoch that fences it (the sandbox's run server honors only
-- the highest epoch it has seen), and when the claim lapses. The owner renews expires_at while connected; another
-- container adopts the run once it lapses (deploy, scale-in, crash). Plain rows with timestamps: no advisory locks or
-- session state, so it behaves the same on Postgres behind a transaction pooler and on Aurora DSQL.
--
-- Aurora DSQL rules followed: no foreign keys (run_id is a bare UUID validated in code), idempotent statements,
-- CREATE INDEX ASYNC with no ASC/DESC.

CREATE TABLE IF NOT EXISTS agent_run_channels (
  run_id UUID PRIMARY KEY,
  owner_id VARCHAR(100) NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1,
  expires_at TIMESTAMP(3) NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX ASYNC IF NOT EXISTS idx_agent_run_channels_expires ON agent_run_channels(expires_at);
