import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
// Plain ESM JavaScript (allowJs), like scripts/tq-e2e-prod-spec.mjs.
import { GATE_HEAP_MB, exitCodeFor, gateNodeOptions } from "../../scripts/run-gate.mjs"

const SCRIPT = path.resolve(__dirname, "../../scripts/run-gate.mjs")
const ROOT = path.resolve(__dirname, "../..")
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ...env } })

describe("gateNodeOptions", () => {
  it("sets the canonical heap when none is present", () => {
    expect(gateNodeOptions(undefined)).toBe(`--max-old-space-size=${GATE_HEAP_MB}`)
  })
  it("overrides a smaller heap injected by the runner (tq's 4096) in both flag spellings, keeping other flags", () => {
    expect(gateNodeOptions("--max-old-space-size=4096")).toBe(`--max-old-space-size=${GATE_HEAP_MB}`)
    expect(gateNodeOptions("--max_old_space_size=2048 --trace-warnings")).toBe(`--trace-warnings --max-old-space-size=${GATE_HEAP_MB}`)
    expect(gateNodeOptions("--enable-source-maps --max-old-space-size 4096")).toBe(`--enable-source-maps --max-old-space-size=${GATE_HEAP_MB}`)
  })
})

describe("run-gate CLI", () => {
  it("runs the command with the canonical heap even when the environment says 4096", () => {
    const result = run(["node", "-e", "process.stdout.write(process.env.NODE_OPTIONS)"], { NODE_OPTIONS: "--max-old-space-size=4096" })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`--max-old-space-size=${GATE_HEAP_MB}`)
  })
  it("propagates a non-zero exit code unchanged", () => {
    expect(run(["node", "-e", "process.exit(7)"]).status).toBe(7)
  })
  it("fails (non-zero) when the child dies from a signal, as a V8 OOM abort does", () => {
    expect(run(["node", "-e", "process.kill(process.pid, 'SIGABRT')"]).status).toBe(exitCodeFor(null, "SIGABRT"))
    expect(exitCodeFor(null, "SIGABRT")).toBeGreaterThan(0)
  })
  it("fails with 127 for a missing command and 2 for no command", () => {
    expect(run(["definitely-not-a-real-binary-xyz"]).status).toBe(127)
    expect(run([]).status).toBe(2)
  })
})

describe("gate wiring", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }
  it.each(["build", "build:e2e", "lint", "typecheck", "test", "test:coverage"])("%s goes through run-gate.mjs", (name) => {
    expect(pkg.scripts[name]).toContain("scripts/run-gate.mjs")
  })
  it("no workflow or script sets its own heap", () => {
    const workflows = path.join(ROOT, ".github/workflows")
    for (const file of fs.readdirSync(workflows)) {
      expect(fs.readFileSync(path.join(workflows, file), "utf8"), file).not.toMatch(/max-old-space-size/)
    }
    expect(JSON.stringify(pkg.scripts)).not.toMatch(/max-old-space-size/)
  })
})
