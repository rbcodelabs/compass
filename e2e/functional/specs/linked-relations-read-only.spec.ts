/**
 * A read-only viewer (an organization member with no workspace membership, in an organization with
 * memberWorkspaceReadOnlyAccess) can open the linked-records panels, but every Unlink must be refused by the server and
 * leave the stored link untouched. Covers the three writers the new controls use: setObjectiveParentKR (Objective
 * "Supports" and Key Result "Supporting Outcomes") and linkFeedbackToOpportunity (Feedback "Linked Opportunity").
 *
 * Everything lives in a synthetic organization and workspace created and removed here.
 */
import pg from "pg";
import { randomUUID } from "node:crypto";
import { test, expect } from "../fixtures/index";
import { E2E_SCHEMA, isolatedE2EConnectionString } from "../fixtures/isolated-database";

const S = `"${E2E_SCHEMA}"`;

test.describe.serial("Linked-records panels as a read-only viewer", () => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const orgSlug = `lro-org-${suffix}`;
  const workspaceSlug = `lro-ws-${suffix}`;
  const base = `/${orgSlug}/${workspaceSlug}`;
  const ids = { org: randomUUID(), workspace: randomUUID(), parentObjective: randomUUID(), childObjective: randomUUID(), kr: randomUUID(), opp: randomUUID(), feedback: randomUUID() };
  const tag = `LRO ${Date.now()}`;
  let pool: pg.Pool;

  const parentOf = async () => (await pool.query(`SELECT parent_key_result_id FROM ${S}.objectives WHERE id = $1`, [ids.childObjective])).rows[0].parent_key_result_id as string | null;
  const feedbackOpp = async () => (await pool.query(`SELECT opportunity_id FROM ${S}.feedback WHERE id = $1`, [ids.feedback])).rows[0].opportunity_id as string | null;

  test.beforeAll(async () => {
    pool = new pg.Pool({ connectionString: isolatedE2EConnectionString() });
    const userId = (await pool.query(`SELECT id FROM ${S}.users WHERE email = 'dev@localhost.dev'`)).rows[0].id;
    await pool.query(`INSERT INTO ${S}.organizations (id, slug, name, member_workspace_read_only_access) VALUES ($1, $2, $3, true)`, [ids.org, orgSlug, `${tag} org`]);
    await pool.query(`INSERT INTO ${S}.organization_members (organization_id, user_id, role) VALUES ($1, $2, 'MEMBER')`, [ids.org, userId]);
    await pool.query(`INSERT INTO ${S}.workspaces (id, organization_id, slug, name) VALUES ($1, $2, $3, $4)`, [ids.workspace, ids.org, workspaceSlug, `${tag} workspace`]);
    // Deliberately NO workspace_members row: the viewer's access is the org-wide read-only fallback.
    await pool.query(`INSERT INTO ${S}.objectives (id, workspace_id, title) VALUES ($1, $2, $3)`, [ids.parentObjective, ids.workspace, `${tag} parent aim`]);
    await pool.query(`INSERT INTO ${S}.key_results (id, objective_id, title, target, current) VALUES ($1, $2, $3, 10, 2)`, [ids.kr, ids.parentObjective, `${tag} metric`]);
    await pool.query(`INSERT INTO ${S}.objectives (id, workspace_id, title, parent_key_result_id) VALUES ($1, $2, $3, $4)`, [ids.childObjective, ids.workspace, `${tag} child aim`, ids.kr]);
    await pool.query(`INSERT INTO ${S}.opportunities (id, workspace_id, title) VALUES ($1, $2, $3)`, [ids.opp, ids.workspace, `${tag} need`]);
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
      await pool.query(`DELETE FROM ${S}.workspaces WHERE id = $1`, [ids.workspace]);
      await pool.query(`DELETE FROM ${S}.organization_members WHERE organization_id = $1`, [ids.org]);
      await pool.query(`DELETE FROM ${S}.organizations WHERE id = $1`, [ids.org]);
    } finally {
      await pool.end();
    }
  });

  test("Objective Supports: Unlink is refused and the link stays", async ({ page }) => {
    await page.goto(`${base}/discovery?detail=objective:${ids.childObjective}`);
    const section = page.getByTestId("objective-supports");
    await expect(section).toBeVisible({ timeout: 30_000 });
    await section.getByRole("button", { name: `Unlink ${tag} metric` }).click();
    await expect(section.getByRole("alert")).toBeVisible({ timeout: 15_000 });
    expect(await parentOf()).toBe(ids.kr);
  });

  test("Key Result Supporting Outcomes: Unlink is refused and the link stays", async ({ page }) => {
    await page.goto(`${base}/discovery?detail=keyResult:${ids.kr}`);
    const section = page.getByTestId("kr-supporting-objectives");
    await expect(section).toBeVisible({ timeout: 30_000 });
    await section.getByRole("button", { name: `Unlink ${tag} child aim` }).click();
    await expect(section.getByRole("alert")).toBeVisible({ timeout: 15_000 });
    expect(await parentOf()).toBe(ids.kr);
  });

  test("Feedback linked opportunity: Unlink is refused and the link stays", async ({ page }) => {
    await page.goto(`${base}/discovery?detail=feedback:${ids.feedback}`);
    const section = page.getByTestId("feedback-linked-opportunity");
    await expect(section).toBeVisible({ timeout: 30_000 });
    await section.getByRole("button", { name: `Unlink ${tag} need` }).click();
    await expect(section.getByRole("alert")).toBeVisible({ timeout: 15_000 });
    expect(await feedbackOpp()).toBe(ids.opp);
  });
});
