import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { buildTqIntegrationSpec, INTEGRATION_RESERVE_MB, runCli } from "../scripts/tq-integration-spec.mjs"

const SCRIPT = path.resolve(__dirname, "../scripts/tq-integration-spec.mjs")
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("buildTqIntegrationSpec", () => {
  const spec = buildTqIntegrationSpec()
  const step = (name: string, from = spec) => {
    const found = from.steps.find((candidate) => candidate.name === name)
    if (!found) throw new Error(`no step ${name}`)
    return found
  }

  it("reserves 3072 MB with database enabled on Node 22", () => {
    expect(INTEGRATION_RESERVE_MB).toBe(3072)
    expect(spec.reserve_mb).toBe(3072)
    expect(spec.database).toBe(true)
    expect(spec.node).toBe("22")
    expect(spec.env.PGSSLMODE).toBe("disable")
    expect(spec.artifacts).toEqual(["integration-results.json"])
  })

  it("orders install, create-e2e-db, prisma-generate, prepare-dev-schema, integration", () => {
    expect(spec.steps.map((candidate) => candidate.name)).toEqual([
      "install",
      "create-e2e-db",
      "prisma-generate",
      "prepare-dev-schema",
      "integration",
    ])
  })

  it("runs the full suite via pnpm run test and verifies with integration-tests.mjs check", () => {
    const run = step("integration").run
    expect(run).toContain("scripts/integration-tests.mjs list")
    expect(run).toContain("corepack pnpm run test --maxWorkers=2")
    expect(run).toContain("scripts/integration-tests.mjs check integration-results.json")
  })

  it("supports targeted --file runs without requiring full-suite check", () => {
    const targeted = buildTqIntegrationSpec({ files: ["__tests__/work-item-sequence.integration.test.ts"] })
    const run = step("integration", targeted).run
    expect(run).toContain("'__tests__/work-item-sequence.integration.test.ts'")
    expect(run).not.toContain("scripts/integration-tests.mjs check")
  })

  it("starts every multi-line step with set -euo pipefail and never sets a Node heap override", () => {
    for (const candidate of [buildTqIntegrationSpec(), buildTqIntegrationSpec({ files: ["a.test.ts"] })]) {
      for (const s of candidate.steps) {
        if (s.run.includes("\n")) expect(s.run.startsWith("set -euo pipefail\n"), s.name).toBe(true)
      }
      expect(JSON.stringify(candidate)).not.toContain("max-old-space-size")
    }
  })

  it("writes a valid JSON spec via CLI --out", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tq-integration-spec-"))
    tempDirs.push(dir)
    const outPath = path.join(dir, "integ.json")
    const result = spawnSync(process.execPath, [SCRIPT, "--out", outPath], { encoding: "utf8" })
    expect(result.status, result.stderr).toBe(0)
    const parsed = JSON.parse(fs.readFileSync(outPath, "utf8")) as ReturnType<typeof buildTqIntegrationSpec>
    expect(parsed.reserve_mb).toBe(3072)
  })

  it("rejects missing-value and unknown CLI flags", () => {
    for (const badArgs of [["--out"], ["--file"], ["--out", "--file"], ["--unknown"]]) {
      expect(() => runCli(badArgs, { writeStdout: () => {} }), `expected failure for ${badArgs.join(" ")}`).toThrow()
    }
  })
})
