/**
 * The Key Result panel's Linked Opportunities / Linked Solutions use the same "Link existing …" dialog as
 * LinkedEntitiesSection. Drives the real UI under TORRES_OST (where the Solution <-> Key Result link is offered),
 * checks the legacy tables, and saves a screenshot of each step to test-results/kr-link-dialog/.
 *
 * Everything lives in a synthetic organization and workspace created and removed here, so the shared e2e workspace
 * is untouched. Raw SQL inserts only ordinary rows and never writes link rows: every link is made through the UI.
 */
import pg from "pg";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { test, expect } from "../fixtures/index";
import { E2E_SCHEMA, isolatedE2EConnectionString } from "../fixtures/isolated-database";

const S = `"${E2E_SCHEMA}"`;
const SHOTS = "test-results/kr-link-dialog";

test.describe.serial("Key Result panel link dialog", () => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const orgSlug = `kr-dlg-org-${suffix}`;
  const workspaceSlug = `kr-dlg-ws-${suffix}`;
  const base = `/${orgSlug}/${workspaceSlug}`;
  const ids = { org: randomUUID(), workspace: randomUUID(), cycle: randomUUID(), objective: randomUUID(), kr: randomUUID(), opp: randomUUID(), otherOpp: randomUUID(), solution: randomUUID() };
  const tag = `KRD ${Date.now()}`;
  let pool: pg.Pool;

  const solutionLinks = async () =>
    (await pool.query(`SELECT count(*)::int AS n FROM ${S}.entity_links WHERE workspace_id = $1 AND link_type = 'SOLUTION_TARGETS_KEY_RESULT' AND from_id = $2 AND to_id = $3`, [ids.workspace, ids.solution, ids.kr])).rows[0].n as number;
  // The Key Result an Opportunity sits under is an OPPORTUNITY_TARGETS_KEY_RESULT entity link, not a column.
  const oppPointer = async () => ((await pool.query(`SELECT to_id FROM ${S}.entity_links WHERE workspace_id = $1 AND link_type = 'OPPORTUNITY_TARGETS_KEY_RESULT' AND from_id = $2`, [ids.workspace, ids.opp])).rows[0]?.to_id ?? null) as string | null;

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
    await pool.query(`INSERT INTO ${S}.key_results (id, objective_id, title, target) VALUES ($1, $2, $3, 10)`, [ids.kr, ids.objective, `${tag} metric`]);
    await pool.query(`INSERT INTO ${S}.opportunities (id, workspace_id, title) VALUES ($1, $2, $3), ($4, $2, $5)`, [ids.opp, ids.workspace, `${tag} alpha need`, ids.otherOpp, `${tag} beta need`]);
    await pool.query(`INSERT INTO ${S}.solutions (id, workspace_id, opportunity_id, title) VALUES ($1, $2, $3, $4)`, [ids.solution, ids.workspace, ids.opp, `${tag} solution`]);
  });

  test.afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query(`DELETE FROM ${S}.entity_links WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.solutions WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.opportunities WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.key_results WHERE id = $1`, [ids.kr]);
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

  test("link and unlink a solution through the dialog", async ({ page }) => {
    await page.goto(`${base}/discovery?detail=keyResult:${ids.kr}`);
    await page.waitForLoadState("networkidle");
    const section = page.getByTestId("linked-solutions");
    await expect(section).toBeVisible({ timeout: 30_000 });
    await expect(section).toContainText("No solutions linked.");
    await page.screenshot({ path: `${SHOTS}/01-panel-empty.png` });

    await section.getByRole("button", { name: /Link existing/ }).click();
    const dialog = page.locator('[data-slot="dialog-content"]');
    await expect(dialog).toBeVisible();
    await dialog.getByRole("combobox").click();
    await page.getByPlaceholder(/Search/).fill("solution");
    const option = page.getByRole("option", { name: new RegExp(`${tag} solution`) });
    await expect(option).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: `${SHOTS}/02-dialog-search.png` });
    await option.click();
    await page.screenshot({ path: `${SHOTS}/03-dialog-selected.png` });
    await dialog.getByRole("button", { name: /^Link / }).click();

    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(section.getByRole("button", { name: `${tag} solution`, exact: true })).toBeVisible({ timeout: 15_000 });
    expect(await solutionLinks()).toBe(1);
    await page.screenshot({ path: `${SHOTS}/04-panel-linked.png` });

    await section.getByRole("button", { name: `Unlink ${tag} solution` }).click();
    await expect(section).toContainText("No solutions linked.", { timeout: 15_000 });
    expect(await solutionLinks()).toBe(0);
    await page.screenshot({ path: `${SHOTS}/05-panel-unlinked.png` });
  });

  test("link and unlink an opportunity, filtering by search", async ({ page }) => {
    await page.goto(`${base}/discovery?detail=keyResult:${ids.kr}`);
    await page.waitForLoadState("networkidle");
    const section = page.getByTestId("linked-relations-opportunity");
    await expect(section).toBeVisible({ timeout: 30_000 });

    await section.getByRole("button", { name: /Link existing/ }).click();
    const dialog = page.locator('[data-slot="dialog-content"]');
    await dialog.getByRole("combobox").click();
    await page.getByPlaceholder(/Search/).fill("beta");
    await expect(page.getByRole("option", { name: new RegExp(`${tag} beta need`) })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("option", { name: new RegExp(`${tag} alpha need`) })).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/06-opportunity-filtered.png` });
    await page.getByPlaceholder(/Search/).fill("alpha");
    await page.getByRole("option", { name: new RegExp(`${tag} alpha need`) }).click();
    await dialog.getByRole("button", { name: /^Link / }).click();

    await expect(section.getByRole("button", { name: new RegExp(`${tag} alpha need`) }).first()).toBeVisible({ timeout: 15_000 });
    expect(await oppPointer()).toBe(ids.kr);
    await page.screenshot({ path: `${SHOTS}/07-opportunity-linked.png` });

    await section.getByRole("button", { name: `Unlink ${tag} alpha need` }).click();
    await expect.poll(oppPointer, { timeout: 15_000 }).toBeNull();
  });
});
