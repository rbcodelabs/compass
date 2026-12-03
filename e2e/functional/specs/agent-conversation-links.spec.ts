import { test, expect } from "../fixtures/index";
import { isolatedE2EConnectionString } from "../fixtures/isolated-database";
import pg from "pg";
import { randomUUID } from "node:crypto";
import path from "node:path";

/**
 * RM-19: agent conversations are linked to the Opportunities, Solutions and Tasks they touch.
 *
 * No LLM turn is needed. The links are written by the MCP tool dispatcher (unit-tested in __tests__/links/conversation-links.test.ts);
 * this spec seeds the links the dispatcher would have written and drives what a person sees:
 *   - the chat's "Linked objects" card (titles + links to the objects),
 *   - the "Conversations" section on an opportunity and a task, limited to conversations the viewer may open,
 *   - removing an automatic link, and the 404 for a conversation the viewer cannot open,
 * at desktop and mobile widths (screenshots land in test-results/agent-conversation-links/).
 */
const S = "compass_dev";
const ORG = "e2e-test-org";
const WORKSPACE = "e2e-workspace";
const SHOTS = path.join(process.cwd(), "test-results", "agent-conversation-links");

test("the chat lists linked objects; opportunities and tasks list only the conversations the viewer may open; auto links are removable", async ({ page, base }) => {
  test.setTimeout(240_000);
  const pool = new pg.Pool({ connectionString: isolatedE2EConnectionString() });
  const suffix = randomUUID().slice(0, 8);
  const visibleTitle = `Planning chat ${suffix}`;
  const privateTitle = `Private chat ${suffix}`;
  const oppTitle = `Linked opportunity ${suffix}`;
  const taskTitle = `Linked task ${suffix}`;
  const visibleId = randomUUID();
  const privateId = randomUUID();
  const oppId = randomUUID();
  const taskId = randomUUID();
  const solutionId = randomUUID();
  const solutionTitle = `Linked solution ${suffix}`;
  const bEmail = `conv-links-b-${suffix}@localhost.dev`;

  try {
    // A second workspace member who owns a conversation the dev user cannot open.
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
      `INSERT INTO "${S}".agent_conversations (id, workspace_id, user_id, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, NOW(), NOW()), ($5, $2, $6, $7, NOW(), NOW())`,
      [visibleId, workspaceId, ids.owner_id, visibleTitle, privateId, b.id, privateTitle],
    );
    await pool.query(`INSERT INTO "${S}".opportunities (id, workspace_id, title) VALUES ($1, $2, $3)`, [oppId, workspaceId, oppTitle]);
    await pool.query(`INSERT INTO "${S}".tasks (id, workspace_id, title) VALUES ($1, $2, $3)`, [taskId, workspaceId, taskTitle]);
    await pool.query(`INSERT INTO "${S}".solutions (id, workspace_id, opportunity_id, title) VALUES ($1, $2, $3, $4)`, [solutionId, workspaceId, oppId, solutionTitle]);
    const link = (type: string, conversation: string, toType: string, to: string) =>
      pool.query(
        `INSERT INTO "${S}".entity_links (workspace_id, link_type, from_type, from_id, to_type, to_id, origin, source, created_at, updated_at)
         VALUES ($1, $2, 'AGENT_CONVERSATION', $3, $4, $5, 'DIRECT', 'AGENT', NOW(), NOW())`,
        [workspaceId, type, conversation, toType, to],
      );
    await link("CONVERSATION_CREATED", visibleId, "OPPORTUNITY", oppId);
    await link("CONVERSATION_MENTIONS", visibleId, "TASK", taskId);
    await link("CONVERSATION_MENTIONS", privateId, "OPPORTUNITY", oppId);
    await link("CONVERSATION_CREATED", privateId, "TASK", taskId);
    await link("CONVERSATION_CREATED", visibleId, "SOLUTION", solutionId);
    await link("CONVERSATION_MENTIONS", privateId, "SOLUTION", solutionId);

    // ── Chat: the Linked objects card lists both objects with titles and links
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/conversations?c=${visibleId}`);
    const card = page.getByRole("region", { name: "Linked objects" });
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.getByRole("link", { name: oppTitle })).toHaveAttribute("href", new RegExp(`${base}/discovery/`));
    await expect(card.getByRole("link", { name: taskTitle })).toHaveAttribute("href", new RegExp(`${base}/tasks/`));
    await expect(card.getByRole("link", { name: solutionTitle })).toBeVisible();
    await expect(card.getByTestId("linked-object")).toHaveCount(3);
    await page.screenshot({ path: path.join(SHOTS, "chat-desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(card).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "chat-mobile.png") });

    // The private conversation is a 404 for this viewer, on the API and in the UI.
    expect((await page.request.get(`/api/agent/conversations/${privateId}/links?workspaceId=${workspaceId}`)).status()).toBe(404);
    expect((await page.request.get(`/api/agent/conversations/${visibleId}/links?workspaceId=${workspaceId}`)).status()).toBe(200);

    // ── Opportunity: only the conversation this viewer may open, with its relationship; the private one never appears
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/discovery/${oppId}`);
    const conversations = page.getByTestId("object-conversations-section");
    await expect(conversations).toBeVisible({ timeout: 30_000 });
    await expect(conversations.getByRole("listitem")).toHaveCount(1);
    await expect(conversations.getByRole("button", { name: new RegExp(`^${visibleTitle}`) })).toBeVisible();
    await expect(conversations.getByText("Created here")).toBeVisible();
    await expect(page.getByText(privateTitle), "an inaccessible conversation's title never reaches the page").toHaveCount(0);
    await page.screenshot({ path: path.join(SHOTS, "opportunity-desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(conversations).toBeVisible();
    await conversations.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, "opportunity-mobile.png") });
    await conversations.getByRole("button", { name: new RegExp(`^${visibleTitle}`) }).click();
    await expect(page).toHaveURL(new RegExp(`detail=conversation(?::|%3A)${visibleId}`));
    const conversationPanel = page.getByRole("dialog", { name: "Conversation", exact: true });
    await expect(conversationPanel).toBeVisible();
    await expect(conversationPanel.getByRole("link", { name: "Open full page" })).toHaveAttribute("href", `${base}/conversations?c=${visibleId}`);
    await expect(conversationPanel.getByRole("region", { name: "Linked objects" }).getByRole("link", { name: oppTitle, exact: true })).toHaveAttribute("href", `${base}/discovery/${oppId}`);

    // ── Task: the same, as "Mentioned"
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/tasks/${taskId}`);
    const taskConversations = page.getByTestId("object-conversations-section");
    await expect(taskConversations.getByRole("button", { name: new RegExp(`^${visibleTitle}`) })).toBeVisible({ timeout: 30_000 });
    await expect(taskConversations.getByText("Mentioned")).toBeVisible();
    await expect(page.getByText(privateTitle)).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOTS, "task-desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await taskConversations.scrollIntoViewIfNeeded();
    await expect(taskConversations).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "task-mobile.png") });

    // ── Solution (opens as a detail panel): only the conversation this viewer may open; the private one never appears
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/solutions?detail=solution:${solutionId}`);
    const solutionConversations = page.getByTestId("object-conversations-section");
    await expect(solutionConversations).toBeVisible({ timeout: 30_000 });
    await expect(solutionConversations.getByRole("listitem")).toHaveCount(1);
    await expect(solutionConversations.getByRole("button", { name: new RegExp(`^${visibleTitle}`) })).toBeVisible();
    await expect(solutionConversations.getByText("Created here")).toBeVisible();
    await expect(page.getByText(privateTitle)).toHaveCount(0);
    await solutionConversations.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, "solution-desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await solutionConversations.scrollIntoViewIfNeeded();
    await expect(solutionConversations).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "solution-mobile.png") });

    // ── Removing an automatic link: gone from the page and from the table; the private conversation's link is untouched
    await page.goto(`${base}/discovery/${oppId}`);
    await page.getByRole("button", { name: `Remove Created here link to ${visibleTitle}` }).click();
    await page.getByRole("button", { name: "Remove link", exact: true }).click();
    await expect(page.getByTestId("object-conversations-section").getByRole("listitem")).toHaveCount(0, { timeout: 15_000 });
    const left = await pool.query<{ from_id: string }>(`SELECT from_id FROM "${S}".entity_links WHERE to_id = $1 AND link_type LIKE 'CONVERSATION_%'`, [oppId]);
    expect(left.rows.map((r) => r.from_id)).toEqual([privateId]);

    // Removing from a task works the same way and leaves the other object links of that conversation alone
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/tasks/${taskId}`);
    await page.getByRole("button", { name: `Remove Mentioned link to ${visibleTitle}` }).click();
    await page.getByRole("button", { name: "Remove link", exact: true }).click();
    await expect(page.getByTestId("object-conversations-section").getByRole("listitem")).toHaveCount(0, { timeout: 15_000 });
    const remaining = await pool.query<{ to_type: string }>(`SELECT to_type FROM "${S}".entity_links WHERE from_id = $1 AND link_type LIKE 'CONVERSATION_%'`, [visibleId]);
    expect(remaining.rows.map((r) => r.to_type)).toEqual(["SOLUTION"]);
  } finally {
    await pool.query(`DELETE FROM "${S}".entity_links WHERE from_id = ANY($1::uuid[])`, [[visibleId, privateId]]);
    await pool.query(`DELETE FROM "${S}".agent_conversations WHERE id = ANY($1::uuid[])`, [[visibleId, privateId]]);
    await pool.query(`DELETE FROM "${S}".solutions WHERE id = $1`, [solutionId]);
    await pool.query(`DELETE FROM "${S}".opportunities WHERE id = $1`, [oppId]);
    await pool.query(`DELETE FROM "${S}".tasks WHERE id = $1`, [taskId]);
    await pool.end();
  }
});

test("chat polish: ToolStrip collapses/expands and LinkedObjectsCard shows Show all N without mobile overflow", async ({ page, base }) => {
  test.setTimeout(240_000);
  const pool = new pg.Pool({ connectionString: isolatedE2EConnectionString() });
  const suffix = randomUUID().slice(0, 8);
  const convId = randomUUID();
  const runId = randomUUID();
  const taskIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  try {
    const {
      rows: [ids],
    } = await pool.query<{ workspace_id: string; owner_id: string }>(
      `SELECT w.id AS workspace_id, (SELECT id FROM "${S}".users WHERE email = 'dev@localhost.dev') AS owner_id
         FROM "${S}".workspaces w JOIN "${S}".organizations o ON o.id = w.organization_id WHERE o.slug = $1 AND w.slug = $2`,
      [ORG, WORKSPACE],
    );
    const workspaceId = ids.workspace_id;
    await pool.query(
      `INSERT INTO "${S}".agent_conversations (id, workspace_id, user_id, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, NOW() - interval '1 minute', NOW())`,
      [convId, workspaceId, ids.owner_id, `Chat polish ${suffix}`],
    );
    await pool.query(
      `INSERT INTO "${S}".agent_messages (id, conversation_id, role, content, author_user_id, created_at)
       VALUES ($1, $2, 'user', 'Check the repo and link four tasks', $3, NOW() - interval '50 seconds')`,
      [randomUUID(), convId, ids.owner_id],
    );
    for (let i = 0; i < taskIds.length; i++) {
      await pool.query(`INSERT INTO "${S}".tasks (id, workspace_id, title) VALUES ($1, $2, $3)`, [taskIds[i], workspaceId, `Polish task ${i + 1} ${suffix}`]);
      await pool.query(
        `INSERT INTO "${S}".entity_links (workspace_id, link_type, from_type, from_id, to_type, to_id, origin, source, created_at, updated_at)
         VALUES ($1, $2, 'AGENT_CONVERSATION', $3, 'TASK', $4, 'DIRECT', 'AGENT', NOW(), NOW())`,
        [workspaceId, i === 0 ? "CONVERSATION_CREATED" : "CONVERSATION_MENTIONS", convId, taskIds[i]],
      );
    }
    const events = [
      { message: { type: "assistant", message: { content: [
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
        { type: "tool_use", id: "t2", name: "Edit", input: { file_path: "components/agent/agent-activity.tsx" } },
        { type: "tool_use", id: "t3", name: "Read", input: { file_path: "components/agent/linked-objects-card.tsx" } },
        { type: "tool_use", id: "t4", name: "WebSearch", input: { query: "wcag focus visible" } },
      ] } } },
      { message: { type: "user", message: { content: [
        { type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false },
        { type: "tool_result", tool_use_id: "t2", content: "ok", is_error: false },
        { type: "tool_result", tool_use_id: "t3", content: "permission denied", is_error: true },
      ] } } },
    ];
    await pool.query(
      `INSERT INTO "${S}".agent_runs
         (id, conversation_id, workspace_id, user_id, status, worker_token_hash, last_heartbeat_at, deadline_at, status_changed_at, last_seq, event_count)
       VALUES ($1, $2, $3, $4, 'RUNNING', $5, NOW(), NOW() + interval '1 hour', NOW() - interval '30 seconds', $6, $6)`,
      [runId, convId, workspaceId, ids.owner_id, randomUUID().replaceAll("-", "").padEnd(64, "6"), events.length + 1],
    );
    await pool.query(
      `INSERT INTO "${S}".agent_run_events (id, run_id, seq, type, payload_json) VALUES ($1, $2, 1, 'status', '{"phase":"running"}')`,
      [randomUUID(), runId],
    );
    for (const [index, payload] of events.entries()) {
      await pool.query(
        `INSERT INTO "${S}".agent_run_events (id, run_id, seq, type, payload_json) VALUES ($1, $2, $3, 'agent', $4)`,
        [randomUUID(), runId, index + 2, JSON.stringify(payload)],
      );
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/conversations?c=${convId}`);
    const toolRegion = page.getByRole("region", { name: "Tool calls" });
    await expect(toolRegion).toBeVisible({ timeout: 30_000 });
    const stripToggle = toolRegion.getByRole("button").first();
    await expect(stripToggle).toHaveAttribute("aria-expanded", "false");
    await expect(stripToggle).toContainText("1 failed");

    const linkedCard = page.getByRole("region", { name: "Linked objects" });
    await expect(linkedCard.getByTestId("linked-object")).toHaveCount(3);
    const showAll = linkedCard.getByRole("button", { name: "Show all 4" });
    await expect(showAll).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "polish-collapsed-desktop.png") });

    await stripToggle.click();
    await expect(stripToggle).toHaveAttribute("aria-expanded", "true");
    await showAll.click();
    await expect(linkedCard.getByTestId("linked-object")).toHaveCount(4);
    await page.screenshot({ path: path.join(SHOTS, "polish-expanded-desktop.png") });

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(toolRegion).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "390px expanded has no horizontal overflow").toBe(true);
    await page.screenshot({ path: path.join(SHOTS, "polish-expanded-mobile.png") });

    await stripToggle.click();
    await linkedCard.getByRole("button", { name: "Show less" }).click();
    await expect(linkedCard.getByTestId("linked-object")).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "390px collapsed has no horizontal overflow").toBe(true);
    await page.screenshot({ path: path.join(SHOTS, "polish-collapsed-mobile.png") });
  } finally {
    const quiet = () => undefined;
    await pool.query(`DELETE FROM "${S}".agent_run_events WHERE run_id = $1`, [runId]).catch(quiet);
    await pool.query(`DELETE FROM "${S}".agent_runs WHERE id = $1`, [runId]).catch(quiet);
    await pool.query(`DELETE FROM "${S}".entity_links WHERE from_id = $1`, [convId]).catch(quiet);
    await pool.query(`DELETE FROM "${S}".agent_messages WHERE conversation_id = $1`, [convId]).catch(quiet);
    await pool.query(`DELETE FROM "${S}".agent_conversations WHERE id = $1`, [convId]).catch(quiet);
    await pool.query(`DELETE FROM "${S}".tasks WHERE id = ANY($1::uuid[])`, [taskIds]).catch(quiet);
    await pool.end();
  }
});
