import { beforeEach, describe, expect, it, vi } from "vitest"

const auth = vi.fn()
const findArtifact = vi.fn()
const resolveAccess = vi.fn()
const objects = new Map<string, Uint8Array>()
const storage = {
  put: vi.fn(async (pathname: string, bytes: Uint8Array) => { objects.set(pathname, bytes); return { pathname, created: true } }),
  get: vi.fn(async (pathname: string) => objects.get(pathname) ?? null),
}

vi.mock("@/auth", () => ({ auth: () => auth() }))
vi.mock("@/lib/db", () => ({ default: () => ({ artifact: { findFirst: (...args: unknown[]) => findArtifact(...args) } }) }))
vi.mock("@/lib/artifact-storage", () => ({ getArtifactStorage: () => storage }))
vi.mock("@/lib/workspace-context", () => ({ resolveWorkspaceAccess: (...args: unknown[]) => resolveAccess(...args) }))

import { POST } from "@/app/api/artifacts/[artifactId]/comment-screenshots/route"
import { GET } from "@/app/api/artifacts/[artifactId]/comment-screenshots/[name]/route"
import { COMMENT_SCREENSHOT_MAX_BYTES, parseCommentScreenshotUrl } from "@/lib/artifact-comment-screenshot"

const WS = "99999999-2222-4333-8444-555555555555"
const ART = "11111111-2222-4333-8444-555555555555"
const jpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9, 9]).toString("base64")}`
const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(new Request("http://localhost/api/artifacts/x/comment-screenshots", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }), { params: Promise.resolve({ artifactId: ART }) })

beforeEach(() => {
  vi.clearAllMocks()
  objects.clear()
  auth.mockResolvedValue({ user: { id: "user-1" } })
  findArtifact.mockResolvedValue({ workspaceId: WS, workspace: { slug: "w", organization: { slug: "o" } } })
  resolveAccess.mockResolvedValue({ workspaceId: WS })
})

describe("POST comment-screenshots", () => {
  it("stores a JPEG privately for a workspace member and returns the read URL", async () => {
    const response = await post({ dataUrl: jpeg })
    expect(response.status).toBe(201)
    const { url } = await response.json()
    expect(parseCommentScreenshotUrl(url)?.artifactId).toBe(ART)
    expect([...objects.keys()][0]).toMatch(new RegExp(`^artifact-comment-screenshots/${WS}/${ART}/`))
    expect(findArtifact).toHaveBeenCalledWith(expect.objectContaining({ where: { id: ART, workspace: { members: { some: { userId: "user-1" } } } } }))
  })

  it("is a 404 without a session, for a non-UUID artifactId, and for an artifact the user is not a member of", async () => {
    auth.mockResolvedValue(null)
    expect((await post({ dataUrl: jpeg })).status).toBe(404)
    auth.mockResolvedValue({ user: { id: "user-1" } })
    const badId = await POST(
      new Request("http://localhost/api/artifacts/x/comment-screenshots", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dataUrl: jpeg }) }),
      { params: Promise.resolve({ artifactId: "../not-a-uuid" }) },
    )
    expect(badId.status).toBe(404)
    expect(findArtifact).not.toHaveBeenCalled()
    findArtifact.mockResolvedValue(null)
    expect((await post({ dataUrl: jpeg })).status).toBe(404)
    expect(storage.put).not.toHaveBeenCalled()
  })

  it("rejects non-JPEG, malformed, oversized and non-JSON bodies without storing anything", async () => {
    expect((await post({ dataUrl: "data:image/png;base64,iVBORw0KGgo=" })).status).toBe(400)
    expect((await post({ dataUrl: 5 })).status).toBe(400)
    expect((await post("not json")).status).toBe(400)
    expect((await post({ dataUrl: `data:image/jpeg;base64,${"A".repeat(COMMENT_SCREENSHOT_MAX_BYTES * 2)}` })).status).toBe(413)
    expect((await post({ dataUrl: jpeg }, { "content-length": String(COMMENT_SCREENSHOT_MAX_BYTES * 3) })).status).toBe(413)
    expect(storage.put).not.toHaveBeenCalled()
  })

  it("reports a storage failure as a 502 rather than a crash", async () => {
    storage.put.mockRejectedValueOnce(new Error("blob down"))
    vi.spyOn(console, "error").mockImplementation(() => {})
    expect((await post({ dataUrl: jpeg })).status).toBe(502)
  })
})

describe("GET comment-screenshots/[name]", () => {
  const name = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg"
  const get = (artifactId = ART, file = name) => GET(new Request("http://localhost/x"), { params: Promise.resolve({ artifactId, name: file }) })
  const key = `artifact-comment-screenshots/${WS}/${ART}/${name.replace(".jpg", "")}.jpg`

  it("serves the bytes privately to someone with access to the artifact's workspace", async () => {
    objects.set(key, new Uint8Array([0xff, 0xd8, 0xff, 1]))
    const response = await get()
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("image/jpeg")
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("content-security-policy")).toContain("sandbox")
    expect(resolveAccess).toHaveBeenCalledWith("o", "w", "user-1")
  })

  it("is a 404 for everything else: no session, no access, other workspace, missing file, odd names", async () => {
    objects.set(key, new Uint8Array([0xff, 0xd8, 0xff, 1]))
    auth.mockResolvedValue(null)
    expect((await get()).status).toBe(404)
    auth.mockResolvedValue({ user: { id: "user-1" } })
    resolveAccess.mockResolvedValue(null)
    expect((await get()).status).toBe(404)
    resolveAccess.mockResolvedValue({ workspaceId: "someone-elses" })
    expect((await get()).status).toBe(404)
    resolveAccess.mockResolvedValue({ workspaceId: WS })
    expect((await get(ART, "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg")).status).toBe(404)
    expect((await get(ART, "../../etc/passwd")).status).toBe(404)
    expect((await get(ART, name.replace(".jpg", ".png"))).status).toBe(404)
    expect((await get("not-a-uuid")).status).toBe(404)
    findArtifact.mockResolvedValue(null)
    expect((await get()).status).toBe(404)
  })
})
