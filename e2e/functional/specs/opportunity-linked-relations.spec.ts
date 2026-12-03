/**
 * The Opportunity panel's driving Key Result and Objectives use the same standard linked-records control as every other
 * panel (rows with Unlink, "Link existing" dialog). Drives the real UI under TORRES_OST, where both are offered, checks
 * the stored link after each step, and saves a screenshot to test-results/opportunity-links/.
 *
 * Everything lives in a synthetic organization and workspace created and removed here, so the shared e2e workspace is
 * untouched. Raw SQL inserts ordinary rows only and never writes link rows: every link is made through the UI, and raw
 * SQL only counts (and deletes, in cleanup) rows in the link tables.
 */
import pg from "pg";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { test, expect } from "../fixtures/index";
import { expectNoRelations, linkExisting, relationRow } from "../fixtures/link-dialog";
import { E2E_SCHEMA, isolatedE2EConnectionString } from "../fixtures/isolated-database";

const S = `"${E2E_SCHEMA}"`;
const SHOTS = "test-results/opportunity-links";

test.describe.serial("Opportunity panel linked records", () => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const orgSlug = `opp-lr-org-${suffix}`;
  const workspaceSlug = `opp-lr-ws-${suffix}`;
  const base = `/${orgSlug}/${workspaceSlug}`;
  const ids = { org: randomUUID(), workspace: randomUUID(), cycle: randomUUID(), objective: randomUUID(), kr1: randomUUID(), kr2: randomUUID(), opp: randomUUID() };
  const tag = `OLR ${Date.now()}`;
  let pool: pg.Pool;

  // The Key Result an Opportunity sits under is an OPPORTUNITY_TARGETS_KEY_RESULT entity link, not a column.
  const pointer = async () => ((await pool.query(`SELECT to_id FROM ${S}.entity_links WHERE workspace_id = $1 AND link_type = 'OPPORTUNITY_TARGETS_KEY_RESULT' AND from_id = $2`, [ids.workspace, ids.opp])).rows[0]?.to_id ?? null) as string | null;
  const directObjectiveLinks = async () =>
    (await pool.query(`SELECT count(*)::int AS n FROM ${S}.entity_links WHERE workspace_id = $1 AND link_type = 'OPPORTUNITY_TARGETS_OBJECTIVE' AND from_id = $2 AND to_id = $3 AND origin = 'DIRECT'`, [ids.workspace, ids.opp, ids.objective])).rows[0].n as number;

  test.beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    pool = new pg.Pool({ connectionString: isolatedE2EConnectionString() });
    const userId = (await pool.query(`SELECT id FROM ${S}.users WHERE email = 'dev@localhost.dev'`)).rows[0].id;
    await pool.query(`INSERT INTO ${S}.organizations (id, slug, name) VALUES ($1, $2, $3)`, [ids.org, orgSlug, `${tag} org`]);
    await pool.query(`INSERT INTO ${S}.organization_members (organization_id, user_id, role) VALUES ($1, $2, 'MEMBER')`, [ids.org, userId]);
    await pool.query(`INSERT INTO ${S}.workspaces (id, organization_id, slug, name, thinking_model) VALUES ($1, $2, $3, $4, 'TORRES_OST')`, [ids.workspace, ids.org, workspaceSlug, `${tag} workspace`]);
    await pool.query(`INSERT INTO ${S}.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'ADMIN')`, [ids.workspace, userId]);
    await pool.query(`INSERT INTO ${S}.okr_cycles (id, workspace_id, title, start_date, end_date) VALUES ($1, $2, $3, '2026-07-01', '2026-09-30')`, [ids.cycle, ids.workspace, `${tag} cycle`]);
    await pool.query(`INSERT INTO ${S}.objectives (id, workspace_id, cycle_id, title) VALUES ($1, $2, $3, $4)`, [ids.objective, ids.workspace, ids.cycle, `${tag} aim`]);
    await pool.query(`INSERT INTO ${S}.key_results (id, objective_id, title, target, current) VALUES ($1, $2, $3, 10, 4), ($4, $2, $5, 10, 1)`, [ids.kr1, ids.objective, `${tag} first metric`, ids.kr2, `${tag} second metric`]);
    await pool.query(`INSERT INTO ${S}.opportunities (id, workspace_id, title) VALUES ($1, $2, $3)`, [ids.opp, ids.workspace, `${tag} need`]);
  });

  test.afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query(`DELETE FROM ${S}.entity_links WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.opportunities WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.key_results WHERE objective_id = $1`, [ids.objective]);
      await pool.query(`DELETE FROM ${S}.objectives WHERE id = $1`, [ids.objective]);
      await pool.query(`DELETE FROM ${S}.okr_cycles WHERE id = $1`, [ids.cycle]);
      await pool.query(`DELETE FROM ${S}.workspace_members WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.workspaces WHERE id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.organization_members WHERE organization_id = $1`, [ids.org]);
      await pool.query(`DELETE FROM ${S}.organizations WHERE id = $1`, [ids.org]);
    } finally {
      await pool.end();
    }
  });

  test("driving key result: link, replace, unlink", async ({ page }) => {
    await page.goto(`${base}/discovery?detail=opportunity:${ids.opp}`);
    await page.waitForLoadState("networkidle");
    const driving = page.getByTestId("opportunity-driving-kr");
    await expect(driving).toBeVisible({ timeout: 30_000 });
    await expectNoRelations(driving);
    await page.screenshot({ path: `${SHOTS}/01-empty.png` });

    await linkExisting(page, driving, `${tag} first metric`);
    await expect(relationRow(driving, `${tag} first metric`)).toBeVisible({ timeout: 15_000 });
    await expect(driving).toContainText("4/10");
    expect(await pointer()).toBe(ids.kr1);
    await page.screenshot({ path: `${SHOTS}/02-linked.png` });

    // Linking another replaces it.
    await linkExisting(page, driving, `${tag} second metric`);
    await expect(relationRow(driving, `${tag} second metric`)).toBeVisible({ timeout: 15_000 });
    await expect(relationRow(driving, `${tag} first metric`)).toHaveCount(0);
    expect(await pointer()).toBe(ids.kr2);

    await driving.getByRole("button", { name: `Unlink ${tag} second metric` }).click();
    await expectNoRelations(driving, 15_000);
    expect(await pointer()).toBeNull();
    await page.screenshot({ path: `${SHOTS}/03-unlinked.png` });
  });

  test("outcomes: link and unlink", async ({ page }) => {
    await page.goto(`${base}/discovery?detail=opportunity:${ids.opp}`);
    await page.waitForLoadState("networkidle");
    const outcomes = page.getByTestId("opportunity-objective-picker");
    await expect(outcomes).toBeVisible({ timeout: 30_000 });
    await expectNoRelations(outcomes);

    await linkExisting(page, outcomes, `${tag} aim`);
    await expect(relationRow(outcomes, `${tag} aim`)).toBeVisible({ timeout: 15_000 });
    expect(await directObjectiveLinks()).toBe(1);
    await page.screenshot({ path: `${SHOTS}/04-outcome-linked.png` });

    await outcomes.getByRole("button", { name: `Unlink ${tag} aim` }).click();
    await expectNoRelations(outcomes, 15_000);
    expect(await directObjectiveLinks()).toBe(0);
  });
});
