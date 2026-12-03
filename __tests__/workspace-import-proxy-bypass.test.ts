import { describe, expect, it, vi } from "vitest"

const authState = vi.hoisted(() => ({
  permissionError: null as Error | null,
}))

vi.mock("@/auth", () => ({
  auth: vi.fn((fn?: unknown) => (typeof fn === "function" ? fn : Promise.resolve(null))),
}))

vi.mock("@/lib/permissions", () => {
  class PermissionError extends Error {}
  return {
    PermissionError,
    isPermissionError: (err: unknown) => err instanceof PermissionError,
    resolveOrgAdmin: vi.fn(async () => {
      if (authState.permissionError) throw authState.permissionError
      return { organizationId: "org-1", prisma: {} }
    }),
  }
})

/**
 * Compiles a simple Next.js string matcher like `"/((?!_next/static|...).+)"` into a RegExp
 * matching full pathnames, mirroring Next.js's path-to-regexp matcher semantics.
 */
function compileGeneralMatcher(pattern: string): RegExp {
  return new RegExp(`^${pattern}$`)
}

describe("proxy.ts matcher bypass for /api/workspace-import/", () => {
  it("excludes /api/workspace-import/ from the general proxy matcher so >10 MB multipart uploads are not truncated", async () => {
    const { config } = await import("@/proxy")
    const generalMatcher = config.matcher.find((entry): entry is string => typeof entry === "string")
    expect(generalMatcher).toBeDefined()
    const regex = compileGeneralMatcher(generalMatcher!)

    // Workspace import routes must NOT pass through proxy.ts (avoids 10 MB body truncation & RAM double-buffering).
    expect(regex.test("/api/workspace-import/acme")).toBe(false)
    expect(regex.test("/api/workspace-import/acme/prepare")).toBe(false)

    // Segment-safe: look-alike paths without the trailing slash remain behind proxy.ts.
    expect(regex.test("/api/workspace-import-evil")).toBe(true)
    expect(regex.test("/api/workspace-import-evil/foo")).toBe(true)

    // Unrelated app and API routes remain matched by proxy.ts.
    expect(regex.test("/acme/settings")).toBe(true)
    expect(regex.test("/api/workspaces")).toBe(true)
    expect(regex.test("/oauth/authorize")).toBe(true)
  })

  it("keeps the v0-preview host matcher intact so preview hosts still intercept all paths", async () => {
    const { config } = await import("@/proxy")
    const previewMatcher = config.matcher.find(
      (entry): entry is { source: string; has: Array<{ type: string; value: string }> } =>
        typeof entry === "object" && entry !== null && "has" in entry,
    )
    expect(previewMatcher).toEqual({
      source: "/:path*",
      has: [{ type: "host", value: "v0-preview\\..+" }],
    })
  })
})

describe("workspace-import route handlers enforce auth directly on every exported method", () => {
  it("only exports POST on both import and prepare routes", async () => {
    const importRoute = await import("@/app/api/workspace-import/[orgSlug]/route")
    const prepareRoute = await import("@/app/api/workspace-import/[orgSlug]/prepare/route")
    const httpMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]

    expect(httpMethods.filter((m) => m in importRoute)).toEqual(["POST"])
    expect(httpMethods.filter((m) => m in prepareRoute)).toEqual(["POST"])
  })

  it("rejects unauthenticated and non-admin callers with 401/403 JSON on both routes", async () => {
    const { PermissionError } = await import("@/lib/permissions")
    const { POST: importPost } = await import("@/app/api/workspace-import/[orgSlug]/route")
    const { POST: preparePost } = await import("@/app/api/workspace-import/[orgSlug]/prepare/route")

    authState.permissionError = new PermissionError("Unauthorized")
    const unauthImport = await importPost(
      new Request("http://localhost/api/workspace-import/acme", { method: "POST" }),
      { params: Promise.resolve({ orgSlug: "acme" }) },
    )
    expect(unauthImport.status).toBe(401)
    expect(await unauthImport.json()).toEqual({ error: "Unauthorized" })

    const unauthPrepare = await preparePost(
      new Request("http://localhost/api/workspace-import/acme/prepare", { method: "POST" }),
      { params: Promise.resolve({ orgSlug: "acme" }) },
    )
    expect(unauthPrepare.status).toBe(401)
    expect(await unauthPrepare.json()).toEqual({ error: "Unauthorized" })

    authState.permissionError = new PermissionError("Forbidden: organization admin required")
    const forbiddenImport = await importPost(
      new Request("http://localhost/api/workspace-import/acme", { method: "POST" }),
      { params: Promise.resolve({ orgSlug: "acme" }) },
    )
    expect(forbiddenImport.status).toBe(403)
    expect(await forbiddenImport.json()).toEqual({ error: "Forbidden: organization admin required" })

    const forbiddenPrepare = await preparePost(
      new Request("http://localhost/api/workspace-import/acme/prepare", { method: "POST" }),
      { params: Promise.resolve({ orgSlug: "acme" }) },
    )
    expect(forbiddenPrepare.status).toBe(403)
    expect(await forbiddenPrepare.json()).toEqual({ error: "Forbidden: organization admin required" })
  })
})
