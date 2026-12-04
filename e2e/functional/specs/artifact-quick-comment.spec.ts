import path from "node:path"
import { test, expect } from "../fixtures/index"
import type { Page, TestInfo } from "@playwright/test"

/**
 * Quick comment on a Compass-hosted artifact: select text to get a Comment pill,
 * or Alt/Option-click an element, then write the comment in a popover anchored at
 * the spot — no "Leave feedback" mode. Runs against the real sandboxed iframe,
 * since jsdom does not execute srcdoc scripts (see artifact-native-feedback.spec.ts).
 *
 * Set QUICK_COMMENT_SHOTS=<dir> to also save screenshots of each step.
 */
async function shot(page: Page, testInfo: TestInfo, name: string) {
  const dir = process.env.QUICK_COMMENT_SHOTS
  if (!dir) return
  await page.screenshot({ path: path.join(dir, `${testInfo.title.slice(0, 24).replace(/\W+/g, "-")}-${name}.png`) })
}

async function createArtifact(page: Page, base: string, title: string) {
  await page.goto(`${base}/docs/artifacts/new`)
  await page.getByLabel("Title").fill(title)
  await page.getByLabel("Self-contained HTML file").setInputFiles({
    name: "rates.html",
    mimeType: "text/html",
    buffer: Buffer.from(
      '<!doctype html><html><head><style>body{font:16px system-ui;padding:24px;background:#fff;color:#171717;max-width:640px}button{display:block;margin-top:16px;padding:10px 16px;border-radius:8px}</style></head><body><h1>Savings rates</h1><p id="lede">Rates are updated every weekday at noon Eastern, using the latest published figures.</p><button id="cta" onclick="document.body.setAttribute(\'data-clicked\',\'yes\')">Open an account</button><input id="note" value="type here"></body></html>',
    ),
  })
  await page.getByRole("button", { name: "Create artifact" }).click()
  await page.waitForURL(/\/docs\/artifacts\/[0-9a-f-]+$/)
  await expect(page.frameLocator("iframe").getByRole("heading", { name: "Savings rates" })).toBeVisible()
}

const pill = (page: Page) => page.getByTestId("artifact-selection-pill")
const popover = (page: Page) => page.getByTestId("artifact-comment-popover")
const pin = (page: Page) => page.getByRole("button", { name: /^Feedback from/ })

test("Selecting text shows a Comment pill, and the comment is written in a popover and pinned with its quote", async ({ page, base }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await createArtifact(page, base, "Quick comment prototype")
  const frame = page.frameLocator("iframe")

  await expect(pill(page)).toHaveCount(0)
  // A triple-click is a real mouse selection of the whole paragraph.
  await frame.locator("#lede").click({ clickCount: 3 })
  await expect(pill(page)).toBeVisible()
  await shot(page, testInfo, "1-selection-pill")

  await pill(page).getByRole("button", { name: "Comment" }).click()
  await expect(pill(page)).toHaveCount(0)
  await expect(popover(page)).toBeVisible()
  await expect(popover(page)).toContainText("Commenting on “Rates are updated every weekday")
  await shot(page, testInfo, "2-popover")

  await page.getByRole("textbox", { name: "Anchored feedback" }).fill("Which timezone is noon in?")
  await page.getByRole("button", { name: "Post feedback" }).click()
  await expect(popover(page)).toHaveCount(0)

  await expect(pin(page)).toBeVisible()
  await pin(page).click()
  await expect(page.getByRole("dialog", { name: /^Feedback from/ })).toContainText("Rates are updated every weekday")
  await expect(page.getByRole("dialog", { name: /^Feedback from/ })).toContainText("Which timezone is noon in?")
  await shot(page, testInfo, "3-pin-with-quote")

  // The comment is stored with the quote and re-anchors after a reload.
  await page.reload()
  await expect(frame.getByRole("heading", { name: "Savings rates" })).toBeVisible()
  await expect(pin(page)).toBeVisible()
})

test("Alt-click comments on an element without activating it; a plain click still reaches the prototype", async ({ page, base }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await createArtifact(page, base, "Alt click prototype")
  const frame = page.frameLocator("iframe")

  // Prove the page's own handler runs for a plain click (nothing is in the way)...
  await frame.getByRole("button", { name: "Open an account" }).click()
  await expect(frame.locator("body")).toHaveAttribute("data-clicked", "yes")
  await frame.locator("body").evaluate((body) => body.removeAttribute("data-clicked"))
  await expect(pill(page)).toHaveCount(0)
  await expect(popover(page)).toHaveCount(0)

  // ...and that Alt-click is swallowed and opens the popover instead.
  await frame.getByRole("button", { name: "Open an account" }).click({ modifiers: ["Alt"] })
  await expect(frame.locator("body")).not.toHaveAttribute("data-clicked", "yes")
  await expect(popover(page)).toBeVisible()
  await expect(popover(page)).toContainText("Commenting on: button")
  await shot(page, testInfo, "1-alt-click-popover")

  await page.getByRole("textbox", { name: "Anchored feedback" }).fill("Make this primary.")
  await page.getByRole("button", { name: "Post feedback" }).click()
  await expect(pin(page)).toBeVisible()
})

test("Escape closes the popover and the Leave feedback button still works", async ({ page, base }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await createArtifact(page, base, "Escape prototype")
  const frame = page.frameLocator("iframe")

  await frame.getByRole("button", { name: "Open an account" }).click({ modifiers: ["Alt"] })
  await expect(popover(page)).toBeVisible()
  await page.getByRole("textbox", { name: "Anchored feedback" }).press("Escape")
  await expect(popover(page)).toHaveCount(0)

  await page.getByRole("button", { name: "Leave feedback" }).click()
  await frame.getByRole("button", { name: "Open an account" }).click()
  await expect(page.getByRole("textbox", { name: "Anchored feedback" })).toBeVisible()
  await expect(frame.locator("body")).not.toHaveAttribute("data-clicked", "yes")
})

test("Selecting text inside a form field does not offer a comment", async ({ page, base }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await createArtifact(page, base, "Field prototype")
  const frame = page.frameLocator("iframe")
  await frame.locator("#note").click()
  await frame.locator("#note").press("ControlOrMeta+a")
  await page.waitForTimeout(500)
  await expect(pill(page)).toHaveCount(0)
})

test("Ask… on a selection opens the Ask palette with the artifact as its context", async ({ page, base }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await createArtifact(page, base, "Ask prototype")
  await page.frameLocator("iframe").locator("#lede").click({ clickCount: 3 })
  await pill(page).getByRole("button", { name: /Ask/ }).click()
  await expect(page.getByPlaceholder(/Search or ask Compass/)).toBeVisible()
  await expect(page.getByRole("dialog")).toContainText("Artifact")
  await expect(page.getByRole("dialog")).toContainText("Rates are updated every weekday")
  await shot(page, testInfo, "1-ask-palette")
})
