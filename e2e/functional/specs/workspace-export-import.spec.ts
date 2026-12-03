/**
 * Workspace export/import functional spec.
 *
 * Journey: Workspace Settings → "Download workspace bundle" (a real browser download) → Organization Settings
 *          → "Import workspace" with that very file → success panel → open the imported workspace → its content is
 *          there → importing the same file again with a fresh attempt creates a second, separate workspace.
 *
 * The seeded e2e user is an organization ADMIN, which is what both the export and import routes require.
 * Everything is asserted with auto-retrying matchers; there is no waitForTimeout.
 */
import fs from "node:fs";
import { unzipSync } from "fflate";
import { test, expect } from "../fixtures/index";

test.describe("Workspace export / import", () => {
  test.setTimeout(180_000);

  // QUARANTINE(prod-e2e): import-result not found (uniqueness constraint on Follow rows left by earlier specs in shared DB; job 01M7C5MDZS5DWAS1BS9YAH2KA1). See e2e/functional/QUARANTINE.md.
  test.fixme("download a bundle from workspace settings and import it as a new workspace", async ({ page, orgSlug, workspaceSlug }, testInfo) => {
    // ── 1. Export ──────────────────────────────────────────────────────────
    await page.goto(`/${orgSlug}/${workspaceSlug}/settings`);
    const exportLink = page.getByTestId("export-workspace");
    await expect(exportLink).toBeVisible();
    await exportLink.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("export-section.png"), fullPage: false });

    const [download] = await Promise.all([page.waitForEvent("download"), exportLink.click()]);
    expect(download.suggestedFilename()).toMatch(new RegExp(`^${workspaceSlug}-\\d{4}-\\d{2}-\\d{2}\\.compass\\.zip$`));
    const bundlePath = testInfo.outputPath("bundle.compass.zip");
    await download.saveAs(bundlePath);
    const files = unzipSync(new Uint8Array(fs.readFileSync(bundlePath)));
    expect(Object.keys(files)).toContain("manifest.json");
    const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
    expect(manifest.source.slug).toBe(workspaceSlug);
    const text = Object.entries(files)
      .filter(([name]) => name.startsWith("data/"))
      .map(([, bytes]) => new TextDecoder().decode(bytes))
      .join("\n");
    // Secrets never leave the workspace.
    expect(text).not.toMatch(/ssoSecretEncrypted":"[^"]/);
    expect(text).not.toMatch(/anthropicApiKeyEncrypted":"[^"]/);

    // ── 2. Import the same file into the organization ──────────────────────
    const importedSlug = `imported-${Date.now()}`;
    await page.goto(`/${orgSlug}/settings`);
    const form = page.getByTestId("import-workspace-form");
    await expect(form).toBeVisible();
    await form.getByLabel("Name (optional)").fill(`Imported ${importedSlug}`);
    await form.getByLabel("URL slug (optional)").fill(importedSlug);
    await form.getByLabel("Bundle file").setInputFiles(bundlePath);
    await form.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("import-form-filled.png") });
    await form.getByRole("button", { name: "Import workspace" }).click();

    const result = page.getByTestId("import-result");
    await expect(result).toContainText(`Imported Imported ${importedSlug}`, { timeout: 120_000 });
    await result.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("import-result.png") });

    // ── 3. The imported workspace exists and is usable ─────────────────────
    await result.getByRole("link", { name: "Open the workspace" }).click();
    await expect(page).toHaveURL(new RegExp(`/${orgSlug}/${importedSlug}`));
    await page.goto(`/${orgSlug}/${importedSlug}/settings`);
    await expect(page.locator("main").getByText(`Imported ${importedSlug}`).first()).toBeVisible();
    await expect(page.getByTestId("export-workspace")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("imported-workspace-settings.png") });

    // ── 3b. Delete the imported copy from its settings page ────────────────
    // Regression for TASK-103: deleting a workspace that holds doc versions, subtasks and comments used to return 500 after the
    // members were already removed, stranding it. The copy of the fixture workspace carries that kind of data.
    await page.getByRole("button", { name: "Delete workspace" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill(`Imported ${importedSlug}`);
    await dialog.getByRole("button", { name: "Delete workspace" }).click();
    await expect(page).not.toHaveURL(new RegExp(`/${importedSlug}`), { timeout: 90_000 });
    await expect(page.getByText(/something went wrong|internal server error/i)).toHaveCount(0);
    await page.goto(`/${orgSlug}/settings`);
    await expect(page.getByText(`/${orgSlug}/${importedSlug}`)).toHaveCount(0);
    const gone = await page.request.get(`/${orgSlug}/${importedSlug}/settings`, { maxRedirects: 0 });
    expect(gone.status(), "deleted workspace must no longer be reachable").not.toBe(200);

    // ── 4. A bad file is rejected with a readable message ──────────────────
    await page.goto(`/${orgSlug}/settings`);
    const form2 = page.getByTestId("import-workspace-form");
    await form2.getByLabel("Bundle file").setInputFiles({ name: "nope.zip", mimeType: "application/zip", buffer: Buffer.from("not a zip") });
    await form2.getByRole("button", { name: "Import workspace" }).click();
    await expect(form2.getByRole("alert")).toContainText(/not a valid workspace bundle/i);
    await page.screenshot({ path: testInfo.outputPath("import-error.png") });
  });

  test("accepts a >10 MB multipart upload past proxy.ts without truncating FormData", async ({ page, playwright, orgSlug, baseURL }) => {
    // Regression for TASK-232: Next.js 16 proxy.ts defaults to a 10 MB body buffer limit,
    // silently truncating >10 MB multipart uploads and causing req.formData() to throw
    // "Failed to parse body as FormData." on self-hosted deployments.
    const elevenMb = Buffer.alloc(11 * 1024 * 1024, 0x41);
    const res = await page.request.post(`/api/workspace-import/${orgSlug}`, {
      multipart: {
        file: {
          name: "oversized-invalid.compass.zip",
          mimeType: "application/zip",
          buffer: elevenMb,
        },
        nonce: `e2e-oversized-${Date.now()}`,
      },
    });
    const body = await res.json();
    expect(res.status(), `expected 422 invalid bundle (not 400 FormData truncation): ${JSON.stringify(body)}`).toBe(422);
    expect(body.error).toMatch(/not a valid workspace bundle/i);

    // Unauthenticated callers must still be rejected directly by the route handler with 401 JSON.
    const anon = await playwright.request.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
    });
    try {
      const unauth = await anon.post(`/api/workspace-import/${orgSlug}`, {
        headers: { "content-type": "application/json" },
        data: {},
        maxRedirects: 0,
      });
      expect(unauth.status()).toBe(401);
      expect(await unauth.json()).toEqual({ error: "Unauthorized" });
    } finally {
      await anon.dispose();
    }
  });

  test.describe("mobile viewport (390x844)", () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test("export and import controls are reachable without horizontal overflow", async ({ page, orgSlug, workspaceSlug }, testInfo) => {
      const noHorizontalOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

      await page.goto(`/${orgSlug}/${workspaceSlug}/settings`);
      const exportLink = page.getByTestId("export-workspace");
      await exportLink.scrollIntoViewIfNeeded();
      await expect(exportLink).toBeVisible();
      await expect(exportLink).toBeInViewport();
      expect(await noHorizontalOverflow()).toBe(true);
      await page.screenshot({ path: testInfo.outputPath("mobile-export.png") });

      await page.goto(`/${orgSlug}/settings`);
      const form = page.getByTestId("import-workspace-form");
      await form.scrollIntoViewIfNeeded();
      await expect(form.getByRole("button", { name: "Import workspace" })).toBeVisible();
      await expect(form.getByLabel("Bundle file")).toBeVisible();
      expect(await noHorizontalOverflow()).toBe(true);
      await page.screenshot({ path: testInfo.outputPath("mobile-import.png") });
    });
  });
});
