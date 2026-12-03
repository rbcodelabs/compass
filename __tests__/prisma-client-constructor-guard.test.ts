import { ESLint } from "eslint"
import { describe, expect, it } from "vitest"

/**
 * Guards the ESLint rule that stops bare `new PrismaClient({ ... })` constructors from returning.
 *
 * Why it matters: without an explicit type argument, TypeScript infers a distinct options type at
 * every call site and re-instantiates the whole 159-model Prisma client type for each one. About 49
 * bare sites cost ~37% of all types, ~25% of tsc time and ~1.3 GB of peak RSS (Compass doc "Prisma
 * type reduction for tsc and next build"). The fix is `new PrismaClient<Prisma.PrismaClientOptions>(...)`.
 */
const eslint = new ESLint()

async function messages(code: string) {
  const [result] = await eslint.lintText(code, { filePath: "lib/guard-fixture.ts" })
  return result.messages.filter((m) => m.ruleId === "no-restricted-syntax")
}

describe("PrismaClient constructor guard (eslint no-restricted-syntax)", () => {
  it("rejects a bare constructor and explains why", async () => {
    const found = await messages(`import { PrismaClient } from "@prisma/client"\nexport const c = new PrismaClient({ adapter: {} as never })\n`)
    expect(found).toHaveLength(1)
    expect(found[0].message).toContain("Prisma.PrismaClientOptions")
    expect(found[0].message).toContain("rebuilds the whole Prisma client type")
  })

  it("rejects a bare namespace-qualified constructor", async () => {
    const found = await messages(`import * as P from "@prisma/client"\nexport const c = new P.PrismaClient({ adapter: {} as never })\n`)
    expect(found).toHaveLength(1)
  })

  it("rejects aliased imports, which would hide the constructor", async () => {
    expect(await messages(`import { PrismaClient as Client } from "@prisma/client"\nexport const C = Client\n`)).toHaveLength(1)
    expect(
      await messages(`export async function f() {\n  const { PrismaClient: Client } = await import("@prisma/client")\n  return Client\n}\n`),
    ).toHaveLength(1)
  })

  it("accepts the typed constructor, including dynamic-import destructuring", async () => {
    expect(
      await messages(
        `import { Prisma, PrismaClient } from "@prisma/client"\nexport const c = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: {} as never })\n`,
      ),
    ).toHaveLength(0)
    expect(
      await messages(
        `import type { Prisma } from "@prisma/client"\nexport async function f() {\n  const { PrismaClient } = await import("@prisma/client")\n  return new PrismaClient<Prisma.PrismaClientOptions>({ adapter: {} as never })\n}\n`,
      ),
    ).toHaveLength(0)
  })

  it("does not flag module mocks that merely define a PrismaClient property", async () => {
    expect(await messages(`export const mock = { PrismaClient: class MockPrismaClient {}, other: 1 }\nexport const spread = { ...mock, PrismaClient: mock.PrismaClient }\n`)).toHaveLength(0)
  })
})
