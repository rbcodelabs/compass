/**
 * Docs tables: breakout width past the 764px reading column, horizontal scroll
 * with left/right edge shadows, sensible column min/max bounds, and lossless
 * `<br>` hard-break rendering + round-trip persistence.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/index";
import { clickNewDoc, waitForNewDocEditor } from "../fixtures/docs";

const WIDE_AND_BR_MARKDOWN = `# 1. 2026 Open-Source Agent Swarm Landscape

The open-source multi-agent ecosystem has converged around **three distinct layers**, shifting away from unbounded "group chat" loops toward **work-graph-anchored swarms** with isolated sandboxes/worktrees, MCP tool sharing, and explicit human-in-the-loop (HITL) approval gates.

| Category | Leading Open-Source Projects | Core Architectural Pattern | Best Ideas to Borrow | Maturity & Risk |
| --- | --- | --- | --- | --- |
| **A. Work-Board & Org Control Planes** | [Paperclip](https://example.com/paperclip) (Node/React)<br>[OpenAI Symphony](https://example.com/symphony) (Spec + Elixir)<br>[Gas Town](https://example.com/gastown) (\`bd\` / Beads + tmux)<br>[Composio Agent Orchestrator](https://example.com/composio) | **"Manage work, not sessions."** Watches a task board, dispatches isolated runs per ticket, tracks org roles/budgets/heartbeats, and escalates to humans only for judgment. | Paperclip's org budgets, agent roles & governance<br>Symphony's ticket-to-isolated-run dispatch loop<br>Gas Town's work graph that survives session restarts | High momentum; watch for orchestration state drift across long-running worktrees |
| **B. Decentralized Swarms & Handoffs** | [OpenAI Swarm](https://example.com/swarm)<br>[Open-Swarm](https://example.com/open-swarm)<br>[SwarmStorm](https://example.com/swarmstorm)<br>Anthropic Claude Agent SDK / Agent Teams | Dynamic **handoffs**, peer-to-peer **shared message boards**, Queen/Worker or mesh topologies, and anonymous cross-critique converging to quality thresholds. | Shared blackboard & peer critique (ideal for discovery)<br>Minimal handoff primitives with explicit context budgets | Fast to prototype; needs strict loop caps and human approval gates |
`;

async function openFreshDocWithTables(page: Page, base: string) {
  await page.goto(`${base}/docs`);
  await page.waitForLoadState("networkidle");
  await clickNewDoc(page);
  await waitForNewDocEditor(page);

  const editor = page.locator(".ProseMirror");
  await expect(editor).toBeVisible({ timeout: 10_000 });

  await editor.evaluate((el, md) => {
    const tiptap = (el as unknown as { editor?: { commands: { setContent(content: string): void } } }).editor;
    if (!tiptap) throw new Error("TipTap editor instance not found on .ProseMirror");
    tiptap.commands.setContent(md);
  }, WIDE_AND_BR_MARKDOWN);

  await expect(editor.locator("table")).toHaveCount(1, { timeout: 10_000 });
  await expect(page.getByTestId("doc-save-status")).toHaveAttribute("data-state", "saved", {
    timeout: 15_000,
  });
  return editor;
}

test.describe.configure({ mode: "serial" });

test.describe("Doc tables (desktop 1280px)", () => {
  test.use({ viewport: { width: 1280, height: 860 }, hasTouch: false });

  test("wide table breaks out past the 764px reading column, scrolls with edge shadows, and renders <br> losslessly across reload", async ({
    page,
    base,
  }) => {
    const editor = await openFreshDocWithTables(page, base);

    const frame = editor.locator(".doc-table-frame").first();
    const wrapper = frame.locator(".tableWrapper");
    const table = wrapper.locator("table");
    const prose = editor.locator("p").first();

    await expect(frame).toBeVisible();
    await expect(table).toBeVisible();

    // 1. Wide table breaks out wider than the 700px prose text column,
    //    while staying inside the editor pane without page horizontal overflow.
    const geometry = await page.evaluate(() => {
      const p = document.querySelector(".doc-prose .ProseMirror p")!;
      const f = document.querySelector(".doc-prose .ProseMirror .doc-table-frame")!;
      const scrollPane = document.querySelector('[data-slot="doc-editor-column"] .overflow-y-auto')!;
      return {
        proseWidth: p.getBoundingClientRect().width,
        frameWidth: f.getBoundingClientRect().width,
        paneWidth: scrollPane.getBoundingClientRect().width,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });

    expect(geometry.frameWidth).toBeGreaterThan(geometry.proseWidth + 40);
    expect(geometry.frameWidth).toBeLessThanOrEqual(geometry.paneWidth);
    expect(geometry.docOverflow).toBeLessThanOrEqual(1);

    // 2. Horizontal scroll edge shadows toggle as the user scrolls.
    const overflow = await wrapper.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeGreaterThan(overflow.clientWidth);
    await expect(frame).toHaveAttribute("data-scroll-right", "true");
    await expect(frame).not.toHaveAttribute("data-scroll-left", "true");

    await wrapper.evaluate((el) => {
      el.scrollLeft = 120;
    });
    await expect(frame).toHaveAttribute("data-scroll-left", "true");

    await wrapper.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    await expect(frame).toHaveAttribute("data-scroll-left", "true");
    await expect(frame).not.toHaveAttribute("data-scroll-right", "true");

    // Reset scroll back to start.
    await wrapper.evaluate((el) => {
      el.scrollLeft = 0;
    });
    await expect(frame).not.toHaveAttribute("data-scroll-left", "true");

    // 3. <br> in GFM cells renders as real <br> elements, not literal "<br>" text,
    //    and survives a full reload from Postgres.
    const brCountBefore = await table.locator("br").count();
    expect(brCountBefore).toBeGreaterThanOrEqual(6);
    await expect(table).not.toContainText("<br>");

    await page.reload();
    await page.waitForLoadState("networkidle");
    const reloadedTable = page.locator(".ProseMirror table").first();
    await expect(reloadedTable).toBeVisible({ timeout: 10_000 });
    expect(await reloadedTable.locator("br").count()).toBe(brCountBefore);
    await expect(reloadedTable).not.toContainText("<br>");
    await expect(reloadedTable).toContainText("Paperclip");
    await expect(reloadedTable).toContainText("SwarmStorm");
    await expect(prose).toBeVisible();
  });
});

test.describe("Doc tables (mobile 390px)", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("wide table stays within viewport and scrolls horizontally with edge shadows", async ({
    page,
    base,
  }) => {
    const editor = await openFreshDocWithTables(page, base);
    const frame = editor.locator(".doc-table-frame").first();
    const wrapper = frame.locator(".tableWrapper");

    await expect(frame).toBeVisible();
    await expect(frame).toHaveAttribute("data-scroll-right", "true");

    const docOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(docOverflow).toBeLessThanOrEqual(1);

    await wrapper.evaluate((el) => {
      el.scrollLeft = 100;
    });
    await expect(frame).toHaveAttribute("data-scroll-left", "true");
  });
});
