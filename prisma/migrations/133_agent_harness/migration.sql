-- Per-agent execution harness (nullable; NULL = deployment default).
-- Additive, DSQL-safe, no backfill, no index.
ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "harness" VARCHAR(30);
