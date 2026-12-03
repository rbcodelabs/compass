/** The public portal feedback route on the S3 backend: an attachment stored as the app route must be this workspace's own. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mockWorkspace = { findFirst: vi.fn() }
const mockFeedbackItem = { create: vi.fn() }
vi.mock("@/lib/db", () => ({ default: () => ({ workspace: mockWorkspace, feedbackItem: mockFeedbackItem }) }))
vi.mock("@/lib/portal-auth", () => ({ getPortalSession: vi.fn() }))
vi.mock("@/lib/work-item-sequence", async () => (await import("./helpers/work-item-sequence-mock")).workItemSequenceMock())

import { POST } from "@/app/api/portal/[orgSlug]/[workspaceSlug]/feedback/route"

const WS = "11111111-2222-3333-4444-555555555555"
const OTHER = "99999999-2222-3333-4444-555555555555"
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"
const attachment = (url: string) => ({ url, filename: "a.png", fileType: "image/png", fileSize: 4 })
const post = (attachments: unknown[]) => POST(
  new NextRequest("http://localhost/api/portal/acme/ws/feedback", { method: "POST", body: JSON.stringify({ title: "T", attachments }), headers: { "Content-Type": "application/json" } }),
  { params: Promise.resolve({ orgSlug: "acme", workspaceSlug: "ws" }) },
)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
  vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
  mockWorkspace.findFirst.mockResolvedValue({ id: WS, feedbackEnabled: true, portalAuthRequired: false })
  mockFeedbackItem.create.mockResolvedValue({ id: "fb-1", title: "T", status: "OPEN", voteCount: 0, type: "IDEA", createdAt: new Date("2026-01-01T00:00:00Z") })
})
afterEach(() => vi.unstubAllEnvs())

describe("POST portal feedback with S3 route-form attachments", () => {
  it("accepts a file in this workspace's own namespace", async () => {
    const response = await post([attachment(`/api/files/public/feedback/${WS}/${UUID}-a.png`)])
    expect(response.status).toBe(200)
    expect(mockFeedbackItem.create).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["another workspace's file", `/api/files/public/feedback/${OTHER}/${UUID}-a.png`],
    ["an embed screenshot", `/api/files/public/embed-feedback/${WS}/s1/capture-${UUID}.png`],
    ["a branding logo", `/api/files/public/branding/${UUID}-logo.png`],
  ])("rejects %s with a 422 and creates nothing", async (_label, url) => {
    const response = await post([attachment(url)])
    expect(response.status).toBe(422)
    expect(mockFeedbackItem.create).not.toHaveBeenCalled()
  })

  it("rejects the route form entirely when the backend is not s3", async () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    expect((await post([attachment(`/api/files/public/feedback/${WS}/${UUID}-a.png`)])).status).toBe(422)
    expect(mockFeedbackItem.create).not.toHaveBeenCalled()
  })

  it("one foreign file among several rejects the whole submission", async () => {
    const response = await post([attachment(`/api/files/public/feedback/${WS}/${UUID}-a.png`), attachment(`/api/files/public/feedback/${OTHER}/${UUID}-b.png`)])
    expect(response.status).toBe(422)
  })
})
