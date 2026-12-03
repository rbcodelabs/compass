import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
// The generator is plain ESM JavaScript (allowJs); it is run by hand to produce a `tq submit --spec` file.
import { buildTqSpec, runCli } from "../scripts/tq-e2e-prod-spec.mjs"

const SCRIPT = path.resolve(__dirname, "../scripts/tq-e2e-prod-spec.mjs")
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("buildTqSpec", () => {
  const spec = buildTqSpec({ specs: ["e2e/functional/specs/analytics.spec.ts"] })
  const step = (name: string, from = spec) => {
    const found = from.steps.find((candidate) => candidate.name === name)
    if (!found) throw new Error(`no step ${name}`)
    return found
  }

  it("orders install, browsers, database, build, assert, e2e and leaves unflaggedAssert off by default", () => {
    expect(spec.steps.map((candidate) => candidate.name)).toEqual(["install", "playwright-browsers", "create-e2e-db", "build", "assert", "e2e"])
    expect(buildTqSpec().steps.some((candidate) => candidate.name === "build-unflagged-assert")).toBe(false)
  })

  it("sets PLAYWRIGHT_SKIP_BROWSER_GC=1 in env to avoid shared browser cache contention across workers", () => {
    expect(spec.env.PLAYWRIGHT_SKIP_BROWSER_GC).toBe("1")
  })

  it("builds with CI=1 and the mock-auth flag through pnpm build:e2e, only in the build step", () => {
    expect(step("build").run).toContain("CI=1")
    expect(step("build").run).toContain("build:e2e")
    for (const name of ["install", "playwright-browsers", "create-e2e-db", "assert", "e2e"]) expect(step(name).run).not.toContain("COMPASS_E2E_MOCK_AUTH_BUILD")
  })

  it("asserts that the flagged artifact contains the marker, so the unflagged assert cannot be vacuous", () => {
    expect(step("assert").run).toContain("compass-e2e-mock-auth-v1")
  })

  it("runs the suite against the compass_e2e database on the prod server with COMPASS_ENV=development and the requested specs", () => {
    const run = step("e2e").run
    expect(run).toContain("compass_e2e")
    expect(run).toContain('export COMPASS_ENV="${COMPASS_ENV:-development}"')
    expect(run).toContain("E2E_SERVER=prod")
    expect(run).toContain("e2e/functional/specs/analytics.spec.ts")
    expect(step("build").run).not.toContain("COMPASS_ENV")
    expect(spec.database).toBe(true)
    expect(spec.reserve_mb).toBe(8192)
  })

  it("can build an unflagged artifact first and prove it contains no marker", () => {
    const withUnflagged = buildTqSpec({ specs: [], unflaggedAssert: true })
    const build = step("build-unflagged-assert", withUnflagged)
    expect(build.run).toContain("pnpm build")
    expect(withUnflagged.steps.map((candidate) => candidate.name).indexOf("build-unflagged-assert")).toBeLessThan(
      withUnflagged.steps.map((candidate) => candidate.name).indexOf("build"),
    )
  })

  it("a control job pins the dev server explicitly, since prod is now the default", () => {
    expect(step("e2e", buildTqSpec({ specs: [], control: true })).run).toContain("E2E_SERVER=dev")
  })

  it("runs the full suite when no specs are given", () => {
    expect(step("e2e", buildTqSpec({ specs: [] })).run).not.toContain("e2e/functional/specs/")
    expect(step("e2e", buildTqSpec({ specs: [] })).run).toMatch(/corepack pnpm run test:e2e:functional$/)
  })

  it("passes --shard=k/N for both empty and non-empty specs", () => {
    const shard1Full = step("e2e", buildTqSpec({ specs: [], shard: "1/2" })).run
    const shard2Full = step("e2e", buildTqSpec({ specs: [], shard: "2/2" })).run
    expect(shard1Full).toMatch(/corepack pnpm run test:e2e:functional -- --shard=1\/2$/)
    expect(shard2Full).toMatch(/corepack pnpm run test:e2e:functional -- --shard=2\/2$/)

    const shard1Filtered = step("e2e", buildTqSpec({ specs: ["a.spec.ts", "b.spec.ts"], shard: "1/2" })).run
    const shard2Filtered = step("e2e", buildTqSpec({ specs: ["a.spec.ts", "b.spec.ts"], shard: "2/2" })).run
    expect(shard1Filtered).toMatch(/corepack pnpm run test:e2e:functional -- --shard=1\/2 a\.spec\.ts b\.spec\.ts$/)
    expect(shard2Filtered).toMatch(/corepack pnpm run test:e2e:functional -- --shard=2\/2 a\.spec\.ts b\.spec\.ts$/)
  })

  it.each(["0/2", "3/2", "1/0", "1", "abc", "1/2; rm -rf", ""])("rejects invalid shard %j", (badShard) => {
    expect(() => buildTqSpec({ specs: [], shard: badShard })).toThrow(/shard/i)
  })

  it(
    "writes N shard spec files via CLI --shards N --out-prefix <prefix> and prints their paths",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tq-e2e-prod-spec-"))
      tempDirs.push(dir)
      const prefix = path.join(dir, "e2e")
      const result = spawnSync(process.execPath, [SCRIPT, "--shards", "2", "--out-prefix", prefix], { encoding: "utf8" })
      expect(result.status, result.stderr).toBe(0)

      const expectedPaths = [path.join(dir, "e2e-1-of-2.json"), path.join(dir, "e2e-2-of-2.json")]
      expect(result.stdout.trim().split("\n")).toEqual(expectedPaths)

      const shard1 = JSON.parse(fs.readFileSync(expectedPaths[0], "utf8")) as ReturnType<typeof buildTqSpec>
      const shard2 = JSON.parse(fs.readFileSync(expectedPaths[1], "utf8")) as ReturnType<typeof buildTqSpec>
      expect(step("e2e", shard1).run).toMatch(/corepack pnpm run test:e2e:functional -- --shard=1\/2$/)
      expect(step("e2e", shard2).run).toMatch(/corepack pnpm run test:e2e:functional -- --shard=2\/2$/)
      expect(shard1.steps.some((candidate) => candidate.name === "build-unflagged-assert")).toBe(false)
    },
    20_000,
  )

  it(
    "supports CLI --shard k/N for a single generated spec",
    () => {
      const single = spawnSync(process.execPath, [SCRIPT, "--shard", "1/2"], { encoding: "utf8" })
      expect(single.status, single.stderr).toBe(0)
      const parsed = JSON.parse(single.stdout) as ReturnType<typeof buildTqSpec>
      expect(step("e2e", parsed).run).toMatch(/corepack pnpm run test:e2e:functional -- --shard=1\/2$/)
    },
    20_000,
  )

  it("rejects conflicting, missing-value, and unknown CLI flags in-process", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tq-e2e-prod-spec-"))
    tempDirs.push(dir)
    const prefix = path.join(dir, "e2e")
    for (const badArgs of [
      ["--shards", "2"],
      ["--out-prefix", prefix],
      ["--shards", "2", "--out-prefix", prefix, "--shard", "1/2"],
      ["--shards", "2", "--out-prefix", prefix, "--out", path.join(dir, "single.json")],
      ["--shards", "0", "--out-prefix", prefix],
      ["--spec"],
      ["--out"],
      ["--e2e-env"],
      ["--shard"],
      ["--shards"],
      ["--out-prefix"],
      ["--out", "--control"],
      ["--spec", "--unflagged-assert"],
      ["--unknown"],
    ]) {
      expect(() => runCli(badArgs, { writeStdout: () => {} }), `expected failure for ${badArgs.join(" ")}`).toThrow()
    }
  })
})

describe("buildTqSpec step strictness", () => {
  it("starts every multi-line step with set -euo pipefail (tq runs steps under plain bash -c, so only the last command's status counts)", () => {
    for (const options of [{}, { unflaggedAssert: true }, { control: true }]) {
      for (const step of buildTqSpec(options).steps) {
        if (step.run.includes("\n")) expect(step.run.startsWith("set -euo pipefail\n"), step.name).toBe(true)
      }
    }
  })
  it("never sets a Node heap itself (pnpm scripts own it)", () => {
    expect(JSON.stringify(buildTqSpec({ unflaggedAssert: true }))).not.toContain("max-old-space-size")
  })
  it("makes the unflagged build step fail when the build fails, instead of reporting rm -rf .next's status", () => {
    const step = buildTqSpec({ unflaggedAssert: true }).steps.find((s) => s.name === "build-unflagged-assert")!
    const stub = step.run.replace("corepack pnpm build", "false")
    const result = spawnSync("bash", ["-c", stub], { encoding: "utf8", cwd: os.tmpdir() })
    expect(result.status).not.toBe(0)
  })
})
