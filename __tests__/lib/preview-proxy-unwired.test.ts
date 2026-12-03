// @vitest-environment node
/**
 * lib/preview-proxy.ts is a library only. It forwards the browser's Cookie and Authorization headers to an untrusted, agent-written app, so it is safe
 * only while nothing can reach it. This fails the moment any non-test source imports it, so wiring it is a deliberate change that has to delete this
 * guard in the same PR, where a reviewer sees it (and the checklist in the header of lib/preview-proxy.ts).
 */
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const ROOT = path.resolve(__dirname, "../..")
const SKIP_DIRS = new Set(["node_modules", ".next", ".git", ".worktrees", ".claude", ".design", "__tests__", "e2e", "coverage", "test-results", "playwright-report"])
const SOURCE = /\.(?:[cm]?[jt]sx?)$/
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
// `/preview-proxy` with the slash directly before it does not match `v0-preview-proxy`.
const IMPORT = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)["'][^"']*\/preview-proxy(?:\.[cm]?[jt]s)?["']/

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(path.join(dir, entry.name))
    } else if (SOURCE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      yield path.join(dir, entry.name)
    }
  }
}

describe("lib/preview-proxy.ts stays unwired", () => {
  it("is imported by no non-test source file", () => {
    const importers = [...walk(ROOT)]
      .filter((file) => file !== path.join(ROOT, "lib/preview-proxy.ts"))
      .filter((file) => IMPORT.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(ROOT, file))
    expect(importers).toEqual([])
  })

  it("the matcher itself recognises an import and ignores the v0 preview proxy", () => {
    expect(IMPORT.test(`import { createPreviewProxy } from "@/lib/preview-proxy"`)).toBe(true)
    expect(IMPORT.test(`const m = await import("../lib/preview-proxy")`)).toBe(true)
    expect(IMPORT.test(`import { previewHost } from "@/lib/v0-preview-proxy"`)).toBe(false)
  })
})
