/**
 * Supporting Outcomes (Key Result panel), Supports (Objective panel) and the Feedback panel's linked opportunity are
 * editable from the panel with the standard linked-records control (header link icon + dialog, icon Unlink). Drives the
 * real UI, checks the stored pointer after each step, and saves screenshots to test-results/okr-hierarchy-links/.
 *
 * Everything lives in a synthetic organization and workspace created and removed here; the shared e2e workspace is
 * untouched.
 */
import pg from "pg";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { test, expect } from "../fixtures/index";
import { expectNoRelations, linkExisting, relationRow } from "../fixtures/link-dialog";
import { E2E_SCHEMA, isolatedE2EConnectionString } from "../fixtures/isolated-database";

const S = `"${E2E_SCHEMA}"`;
const SHOTS = "test-results/okr-hierarchy-links";

test.describe.serial("Editable relations in the OKR and Feedback panels", () => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const orgSlug = `okr-hl-org-${suffix}`;
  const workspaceSlug = `okr-hl-ws-${suffix}`;
  const base = `/${orgSlug}/${workspaceSlug}`;
  const ids = { org: randomUUID(), workspace: randomUUID(), cycle: randomUUID(), parentObjective: randomUUID(), childObjective: randomUUID(), kr: randomUUID(), opp: randomUUID(), otherOpp: randomUUID(), feedback: randomUUID() };
  const tag = `OHL ${Date.now()}`;
  let pool: pg.Pool;

  const parentOf = async () => (await pool.query(`SELECT parent_key_result_id FROM ${S}.objectives WHERE id = $1`, [ids.childObjective])).rows[0].parent_key_result_id as string | null;
  const feedbackOpp = async () => (await pool.query(`SELECT opportunity_id FROM ${S}.feedback WHERE id = $1`, [ids.feedback])).rows[0].opportunity_id as string | null;

  test.beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    pool = new pg.Pool({ connectionString: isolatedE2EConnectionString() });
    const userId = (await pool.query(`SELECT id FROM ${S}.users WHERE email = 'dev@localhost.dev'`)).rows[0].id;
    await pool.query(`INSERT INTO ${S}.organizations (id, slug, name) VALUES ($1, $2, $3)`, [ids.org, orgSlug, `${tag} org`]);
    await pool.query(`INSERT INTO ${S}.organization_members (organization_id, user_id, role) VALUES ($1, $2, 'MEMBER')`, [ids.org, userId]);
    await pool.query(`INSERT INTO ${S}.workspaces (id, organization_id, slug, name) VALUES ($1, $2, $3, $4)`, [ids.workspace, ids.org, workspaceSlug, `${tag} workspace`]);
    await pool.query(`INSERT INTO ${S}.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'ADMIN')`, [ids.workspace, userId]);
    await pool.query(`INSERT INTO ${S}.okr_cycles (id, workspace_id, title, start_date, end_date, status) VALUES ($1, $2, $3, '2026-07-01', '2026-09-30', 'ACTIVE')`, [ids.cycle, ids.workspace, `${tag} cycle`]);
    await pool.query(`INSERT INTO ${S}.objectives (id, workspace_id, cycle_id, title) VALUES ($1, $2, $3, $4)`, [ids.parentObjective, ids.workspace, ids.cycle, `${tag} parent aim`]);
    // A cycle-less Objective is eligible to support a Key Result and to be supported by one.
    await pool.query(`INSERT INTO ${S}.objectives (id, workspace_id, cycle_id, title) VALUES ($1, $2, NULL, $3)`, [ids.childObjective, ids.workspace, `${tag} child aim`]);
    await pool.query(`INSERT INTO ${S}.key_results (id, objective_id, title, target, current) VALUES ($1, $2, $3, 10, 2)`, [ids.kr, ids.parentObjective, `${tag} parent metric`]);
    await pool.query(`INSERT INTO ${S}.opportunities (id, workspace_id, title) VALUES ($1, $2, $3), ($4, $2, $5)`, [ids.opp, ids.workspace, `${tag} first need`, ids.otherOpp, `${tag} second need`]);
    await pool.query(`INSERT INTO ${S}.feedback (id, workspace_id, opportunity_id, title, status) VALUES ($1, $2, $3, $4, 'OPEN')`, [ids.feedback, ids.workspace, ids.opp, `${tag} feedback`]);
  });

  test.afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query(`DELETE FROM ${S}.feedback WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.opportunities WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`UPDATE ${S}.objectives SET parent_key_result_id = NULL WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.key_results WHERE objective_id = $1`, [ids.parentObjective]);
      await pool.query(`DELETE FROM ${S}.objectives WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.okr_cycles WHERE id = $1`, [ids.cycle]);
      await pool.query(`DELETE FROM ${S}.workspace_members WHERE workspace_id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.workspaces WHERE id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.organization_members WHERE organization_id = $1`, [ids.org]);
      await pool.query(`DELETE FROM ${S}.organizations WHERE id = $1`, [ids.org]);
    } finally {
      await pool.end();
    }
  });

  test("Key Result panel: link and unlink a supporting objective", async ({ page }) => {
    await page.goto(`${base}/discovery?detail=keyResult:${ids.kr}`);
    await page.waitForLoadState("networkidle");
    const section = page.getByTestId("kr-supporting-objectives");
    await expect(section).toBeVisible({ timeout: 30_000 });
    await expectNoRelations(section);
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/01-kr-empty.png` });

    await linkExisting(page, section, `${tag} child aim`);
    await expect(relationRow(section, `${tag} child aim`)).toBeVisible({ timeout: 15_000 });
    expect(await parentOf()).toBe(ids.kr);
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/02-kr-linked.png` });

    await section.getByRole("button", { name: `Unlink ${tag} child aim` }).click();
    await expectNoRelations(section, 15_000);
    expect(await parentOf()).toBeNull();
  });

  test("Objective panel: link, replace and unlink the key result it supports", async ({ page }) => {
    await page.goto(`${base}/discovery?detail=objective:${ids.childObjective}`);
    await page.waitForLoadState("networkidle");
    const section = page.getByTestId("objective-supports");
    await expect(section).toBeVisible({ timeout: 30_000 });
    await expectNoRelations(section);

    await linkExisting(page, section, `${tag} parent metric`);
    await expect(relationRow(section, `${tag} parent metric`)).toBeVisible({ timeout: 15_000 });
    expect(await parentOf()).toBe(ids.kr);
    await section.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/03-objective-supports.png` });

    await section.getByRole("button", { name: `Unlink ${tag} parent metric` }).click();
    await expectNoRelations(section, 15_000);
    expect(await parentOf()).toBeNull();
  });

  test("Feedback panel: change and clear the linked opportunity", async ({ page }) => {
    await page.goto(`${base}/discovery?detail=feedback:${ids.feedback}`);
    await page.waitForLoadState("networkidle");
    const section = page.getByTestId("feedback-linked-opportunity");
    await expect(section).toBeVisible({ timeout: 30_000 });
    await expect(relationRow(section, `${tag} first need`)).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: `${SHOTS}/04-feedback-linked.png` });

    // Linking another replaces it.
    await linkExisting(page, section, `${tag} second need`);
    await expect(relationRow(section, `${tag} second need`)).toBeVisible({ timeout: 15_000 });
    await expect(relationRow(section, `${tag} first need`)).toHaveCount(0);
    expect(await feedbackOpp()).toBe(ids.otherOpp);

    await section.getByRole("button", { name: `Unlink ${tag} second need` }).click();
    await expectNoRelations(section, 15_000);
    expect(await feedbackOpp()).toBeNull();
  });
});
