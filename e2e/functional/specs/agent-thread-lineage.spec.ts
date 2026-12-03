import { test, expect } from "../fixtures/index";
import { isolatedE2EConnectionString } from "../fixtures/isolated-database";
import pg from "pg";
import { randomUUID } from "node:crypto";
import path from "node:path";

/**
 * Agent thread lineage UI (#692 / TASK-254):
 * - Parent chat shows "Spawned threads (2)" strip with each child's run status and link;
 * - Child chat shows "Spawned from <parent>" strip linking back to parent;
 * - Chat list nests spawned children under their parent when both are visible;
 * - Privacy (#698/#701): a viewer who can open a WORKSPACE-visible child whose parent or child
 *   is another user's PRIVATE thread never sees the private thread's title or UUID in the API
 *   response or rendered page HTML; and requesting the private thread's lineage directly returns 404.
 * - Captures desktop (1280x800) and mobile (390x844) screenshots in test-results/agent-thread-lineage/.
 */
const S = "compass_dev";
const ORG = "e2e-test-org";
const WORKSPACE = "e2e-workspace";
const SHOTS = path.join(process.cwd(), "test-results", "agent-thread-lineage");

test("thread lineage strip, nested chat list, privacy against private threads, and desktop+mobile views", async ({ page, base }) => {
  test.setTimeout(240_000);
  const pool = new pg.Pool({ connectionString: isolatedE2EConnectionString() });
  const suffix = randomUUID().slice(0, 8);
  const parentId = randomUUID();
  const childRunningId = randomUUID();
  const childDoneId = randomUUID();
  const otherPrivateParentId = randomUUID();
  const sharedChildOfPrivateId = randomUUID();
  const otherPrivateChildId = randomUUID();

  const parentTitle = `Lineage root ${suffix}`;
  const childRunningTitle = `Audit access ${suffix}`;
  const childDoneTitle = `Draft PR ${suffix}`;
  const privateParentTitle = `Secret private root ${suffix}`;
  const sharedChildTitle = `Shared workspace child ${suffix}`;
  const privateChildTitle = `Secret private kid ${suffix}`;
  const bEmail = `lineage-b-${suffix}@localhost.dev`;

  try {
    // Second workspace member who owns private threads dev@localhost.dev cannot open.
    const login = await page.context().browser()!.newContext();
    const csrf = (await (await login.request.get(`${test.info().project.use.baseURL}/api/auth/csrf`)).json()) as { csrfToken: string };
    await login.request.post(`${test.info().project.use.baseURL}/api/auth/callback/dev-credentials`, {
      form: { csrfToken: csrf.csrfToken, email: bEmail, callbackUrl: `${test.info().project.use.baseURL}/dashboard` },
      maxRedirects: 0,
    });
    await login.close();

    const { rows: [b] } = await pool.query<{ id: string }>(`SELECT id FROM "${S}".users WHERE email = $1`, [bEmail]);
    const { rows: [ids] } = await pool.query<{ workspace_id: string; owner_id: string }>(
      `SELECT w.id AS workspace_id, (SELECT id FROM "${S}".users WHERE email = 'dev@localhost.dev') AS owner_id
         FROM "${S}".workspaces w JOIN "${S}".organizations o ON o.id = w.organization_id WHERE o.slug = $1 AND w.slug = $2`,
      [ORG, WORKSPACE],
    );
    const workspaceId = ids.workspace_id;
    await pool.query(
      `INSERT INTO "${S}".workspace_members (id, workspace_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'MEMBER', NOW()) ON CONFLICT (workspace_id, user_id) DO NOTHING`,
      [workspaceId, b.id],
    );

    await pool.query(
      `INSERT INTO "${S}".agent_conversations (id, workspace_id, user_id, title, visibility, created_at, updated_at)
       VALUES
         ($1, $2, $3, $4, 'PRIVATE', NOW() - INTERVAL '3 minutes', NOW() - INTERVAL '1 minute'),
         ($5, $2, $3, $6, 'PRIVATE', NOW() - INTERVAL '2 minutes', NOW() - INTERVAL '30 seconds'),
         ($7, $2, $3, $8, 'PRIVATE', NOW() - INTERVAL '1 minute', NOW() - INTERVAL '20 seconds'),
         ($9, $2, $10, $11, 'PRIVATE', NOW() - INTERVAL '4 minutes', NOW() - INTERVAL '4 minutes'),
         ($12, $2, $10, $13, 'WORKSPACE', NOW() - INTERVAL '2 minutes', NOW() - INTERVAL '10 seconds'),
         ($14, $2, $10, $15, 'PRIVATE', NOW() - INTERVAL '1 minute', NOW() - INTERVAL '1 minute')`,
      [
        parentId, workspaceId, ids.owner_id, parentTitle,
        childRunningId, childRunningTitle,
        childDoneId, childDoneTitle,
        otherPrivateParentId, b.id, privateParentTitle,
        sharedChildOfPrivateId, sharedChildTitle,
        otherPrivateChildId, privateChildTitle,
      ],
    );

    const spawnLink = (fromId: string, toId: string, createdBy: string) =>
      pool.query(
        `INSERT INTO "${S}".entity_links (workspace_id, link_type, from_type, from_id, to_type, to_id, origin, source, created_by_id, created_at, updated_at)
         VALUES ($1, 'AGENT_THREAD_SPAWNED', 'AGENT_CONVERSATION', $2, 'AGENT_CONVERSATION', $3, 'DIRECT', 'AGENT', $4, NOW(), NOW())`,
        [workspaceId, fromId, toId, createdBy],
      );
    await spawnLink(parentId, childRunningId, ids.owner_id);
    await spawnLink(parentId, childDoneId, ids.owner_id);
    await spawnLink(otherPrivateParentId, sharedChildOfPrivateId, b.id);
    await spawnLink(sharedChildOfPrivateId, otherPrivateChildId, b.id);

    // Seed latest run statuses for the two visible children.
    await pool.query(
      `INSERT INTO "${S}".agent_runs (id, conversation_id, workspace_id, user_id, status, worker_token_hash, deadline_at, created_at, updated_at)
       VALUES
         (gen_random_uuid(), $1, $2, $3, 'RUNNING', $4, NOW() + INTERVAL '20 minutes', NOW(), NOW()),
         (gen_random_uuid(), $5, $2, $3, 'SUCCEEDED', $6, NOW() + INTERVAL '20 minutes', NOW(), NOW())`,
      [
        childRunningId, workspaceId, ids.owner_id, `lineage-tok-run-${suffix}`,
        childDoneId, `lineage-tok-done-${suffix}`,
      ],
    );

    // ── 1. Parent thread on /conversations: strip lists both children + statuses, list nests children
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/conversations?c=${parentId}`);
    const strip = page.getByTestId("agent-thread-lineage");
    await expect(strip).toBeVisible({ timeout: 30_000 });
    await expect(strip.getByText("Spawned threads (2)")).toBeVisible();
    const runningLink = strip.getByRole("link", { name: new RegExp(childRunningTitle) });
    const doneLink = strip.getByRole("link", { name: new RegExp(childDoneTitle) });
    await expect(runningLink).toHaveAttribute("href", `${base}/conversations?c=${childRunningId}`);
    await expect(runningLink).toContainText("Running");
    await expect(doneLink).toHaveAttribute("href", `${base}/conversations?c=${childDoneId}`);
    await expect(doneLink).toContainText("Done");
    // Nested chat-list marker appears for spawned rows whose parent is in the list.
    await expect(page.getByLabel("Spawned by another thread").first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "parent-desktop.png") });

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(strip).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "parent-mobile.png") });

    // ── 2. Click through to child thread: strip shows "Spawned from <parent>"
    await page.setViewportSize({ width: 1280, height: 800 });
    await runningLink.click();
    await expect(page).toHaveURL(new RegExp(`${base}/conversations\\?c=${childRunningId}`));
    await expect(strip.getByText("Spawned from")).toBeVisible({ timeout: 30_000 });
    const parentLink = strip.getByRole("link", { name: parentTitle });
    await expect(parentLink).toHaveAttribute("href", `${base}/conversations?c=${parentId}`);
    await page.screenshot({ path: path.join(SHOTS, "child-desktop.png") });

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(strip).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "child-mobile.png") });

    // ── 3. Privacy (#698/#701): private parent and private child are completely hidden
    const sharedRes = await page.request.get(`/api/agent/conversations/${sharedChildOfPrivateId}/lineage?workspaceId=${workspaceId}`);
    expect(sharedRes.status()).toBe(200);
    expect(await sharedRes.json()).toEqual({ parent: null, children: [] });

    const privateRes = await page.request.get(`/api/agent/conversations/${otherPrivateParentId}/lineage?workspaceId=${workspaceId}`);
    expect(privateRes.status()).toBe(404);

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/conversations?c=${sharedChildOfPrivateId}`);
    await expect(page.getByTestId("main-conversation-pane")).toBeVisible({ timeout: 30_000 });
    // Wait for lineage fetch to settle; strip must remain absent.
    await page.waitForTimeout(500);
    await expect(page.getByTestId("agent-thread-lineage")).toHaveCount(0);
    const html = await page.content();
    expect(html).not.toContain(privateParentTitle);
    expect(html).not.toContain(privateChildTitle);
    expect(html).not.toContain(otherPrivateParentId);
    expect(html).not.toContain(otherPrivateChildId);
  } finally {
    await pool.query(`DELETE FROM "${S}".entity_links WHERE from_id = ANY($1::uuid[]) OR to_id = ANY($1::uuid[])`, [
      [parentId, childRunningId, childDoneId, otherPrivateParentId, sharedChildOfPrivateId, otherPrivateChildId],
    ]).catch(() => {});
    await pool.query(`DELETE FROM "${S}".agent_runs WHERE conversation_id = ANY($1::uuid[])`, [
      [parentId, childRunningId, childDoneId, otherPrivateParentId, sharedChildOfPrivateId, otherPrivateChildId],
    ]).catch(() => {});
    await pool.query(`DELETE FROM "${S}".agent_conversations WHERE id = ANY($1::uuid[])`, [
      [parentId, childRunningId, childDoneId, otherPrivateParentId, sharedChildOfPrivateId, otherPrivateChildId],
    ]).catch(() => {});
    await pool.end();
  }
});
