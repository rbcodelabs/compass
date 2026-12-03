import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const root = path.resolve(__dirname, "..")

function readConfig(name: string) {
  const { config, error } = ts.readConfigFile(path.join(root, name), ts.sys.readFile)
  expect(error).toBeUndefined()
  return config as { extends?: string; include?: string[]; exclude?: string[] }
}

describe("app-only build tsconfig", () => {
  it("is what `next build` type-checks", () => {
    expect(fs.readFileSync(path.join(root, "next.config.ts"), "utf8")).toMatch(/tsconfigPath:\s*"tsconfig\.app\.json"/)
  })

  it("leaves tests, e2e and scripts out of the build program", () => {
    const app = readConfig("tsconfig.app.json")
    expect(app.extends).toBe("./tsconfig.json")
    for (const entry of ["__tests__", "**/__tests__", "e2e", "scripts", "**/*.test.ts", "**/*.test.tsx"]) {
      expect(app.exclude).toContain(entry)
    }
  })

  it("keeps the full tsconfig.json (and so `pnpm typecheck`) covering every file", () => {
    const full = readConfig("tsconfig.json")
    for (const entry of ["__tests__", "e2e", "scripts"]) expect(full.exclude ?? []).not.toContain(entry)
    expect(full.include).toContain("**/*.ts")
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> }
    expect(pkg.scripts.typecheck).toBe("node scripts/run-gate.mjs tsc --noEmit")
    expect(pkg.scripts.typecheck).not.toContain("tsconfig.app")
  })
})
