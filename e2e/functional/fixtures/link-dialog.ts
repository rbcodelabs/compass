import { expect, type Locator, type Page } from "@playwright/test"

/** The shared "Link existing …" dialog's content (the detail panel is itself a role=dialog sheet, so scope by slot). */
export const linkDialog = (page: Page): Locator => page.locator('[data-slot="dialog-content"]')

/**
 * A linked record's row (its open button), not the "Unlink <title>" button beside it, which a bare title also matches.
 * The title is matched as a literal, so regex characters in it are safe.
 */
export const relationRow = (scope: Locator, title: string): Locator =>
  scope.getByRole("button", { name: new RegExp(`^(?!Unlink ).*${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) })

/**
 * Links an existing record through the standard control: press "Link existing …" inside `scope`, search for the title,
 * pick it and confirm. Waits for the dialog to close. `scope` must contain exactly one such button.
 */
export async function linkExisting(page: Page, scope: Locator, title: string): Promise<void> {
  await scope.getByRole("button", { name: /^Link existing/ }).click()
  const dialog = linkDialog(page)
  await expect(dialog).toBeVisible()
  await dialog.getByRole("combobox").click()
  await page.locator('input[role="combobox"][placeholder^="Search "]').fill(title)
  await page.getByRole("option", { name: new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).click()
  await dialog.getByRole("button", { name: /^Link / }).click()
  await expect(dialog).toBeHidden({ timeout: 15_000 })
}

/**
 * Asserts a linked-records section has no rows. An empty section shows no placeholder text, only its title and the
 * link icon, so "nothing linked" is the absence of Unlink buttons.
 */
export async function expectNoRelations(scope: Locator, timeout = 5_000): Promise<void> {
  await expect(scope.getByRole("button", { name: /^Unlink / })).toHaveCount(0, { timeout })
}
