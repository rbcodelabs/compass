import { beforeEach, describe, expect, it, vi } from "vitest"

const core = vi.hoisted(() => ({ createComment: vi.fn(), listComments: vi.fn(), getComment: vi.fn(), updateCommentBody: vi.fn(), deleteComment: vi.fn(), setCommentStatus: vi.fn() }))
vi.mock("@/lib/comments", () => core)
const storage = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock("@/lib/artifact-storage", () => ({ getArtifactStorage: () => storage }))

import { LIST_COMMENTS_MAX_IMAGES, addComment, deleteCommentTool, getCommentTool, listCommentsTool, reopenComment, resolveComment, updateComment } from "@/lib/comment-tool-handlers"

const comment = { id: "33333333-3333-3333-3333-333333333333", workspaceId: "11111111-1111-1111-1111-111111111111", targetType: "OPPORTUNITY", targetId: "22222222-2222-2222-2222-222222222222", parentId: null, body: "Useful context", status: "OPEN", authorName: "Claude", authorId: null, authorType: "AGENT", source: "MCP", createdAt: new Date("2026-09-04T12:00:00Z"), updatedAt: new Date("2026-09-04T12:00:00Z") }

beforeEach(() => { vi.clearAllMocks(); storage.get.mockReset() })

describe("generic comment MCP handlers", () => {
  it("creates an agent-authored MCP comment with structured output", async () => {
    core.createComment.mockResolvedValue(comment)
    const result = await addComment({ workspaceId: comment.workspaceId, targetType: "OPPORTUNITY", targetId: comment.targetId, body: comment.body, authorName: "Claude" })
    expect(core.createComment).toHaveBeenCalledWith(expect.objectContaining({ authorType: "AGENT", source: "MCP" }))
    expect(result.structuredContent).toMatchObject({ ok: true, data: { id: comment.id } })
    expect(result.content[0].text).toContain(`ID: ${comment.id}`)
  })

  it("anchors an MCP comment to a whole slide when slideIndex is given", async () => {
    core.createComment.mockResolvedValue({ ...comment, targetType: "ARTIFACT" })
    await addComment({ workspaceId: comment.workspaceId, targetType: "ARTIFACT", targetId: comment.targetId, body: "Slide 2 copy", authorName: "Claude", slideIndex: 1 })
    expect(core.createComment).toHaveBeenCalledWith(expect.objectContaining({
      elementAnchor: { pageUrl: `artifact:${comment.targetId}`, pagePath: "/slides/2", elementSelector: null, slideIndex: 1 },
    }))
    expect(core.createComment.mock.calls[0][0]).not.toHaveProperty("slideIndex")
  })

  it("rejects slideIndex on a non-Artifact target or a reply, and surfaces core errors", async () => {
    const onOpportunity = await addComment({ workspaceId: comment.workspaceId, targetType: "OPPORTUNITY", targetId: comment.targetId, body: "x", authorName: "Claude", slideIndex: 0 })
    expect(onOpportunity.structuredContent).toMatchObject({ ok: false })
    const reply = await addComment({ workspaceId: comment.workspaceId, targetType: "ARTIFACT", targetId: comment.targetId, parentId: comment.id, body: "x", authorName: "Claude", slideIndex: 0 })
    expect(reply.structuredContent).toMatchObject({ ok: false })
    expect(core.createComment).not.toHaveBeenCalled()
    core.createComment.mockRejectedValue(new Error("Slide index is allowed only on SLIDE_DECK Artifacts."))
    const notDeck = await addComment({ workspaceId: comment.workspaceId, targetType: "ARTIFACT", targetId: comment.targetId, body: "x", authorName: "Claude", slideIndex: 0 })
    expect(notDeck.content[0].text).toContain("SLIDE_DECK")
  })

  it("lists comments with count", async () => {
    core.listComments.mockResolvedValue([comment])
    const result = await listCommentsTool({ workspaceId: comment.workspaceId, targetType: "OPPORTUNITY", targetId: comment.targetId })
    expect(result.structuredContent.data).toMatchObject({ count: 1 })
  })

  it("returns structured failures for missing comments", async () => {
    core.getComment.mockResolvedValue(null)
    expect((await getCommentTool({ commentId: comment.id })).structuredContent.ok).toBe(false)
    core.updateCommentBody.mockResolvedValue(null)
    expect((await updateComment({ commentId: comment.id, body: "new" })).structuredContent.ok).toBe(false)
    core.deleteComment.mockResolvedValue(null)
    expect((await deleteCommentTool({ commentId: comment.id })).structuredContent.ok).toBe(false)
  })

  it("resolves and reopens via the shared status service", async () => {
    core.setCommentStatus.mockResolvedValueOnce({ ...comment, status: "RESOLVED" }).mockResolvedValueOnce(comment)
    expect((await resolveComment({ commentId: comment.id })).structuredContent.data).toMatchObject({ status: "RESOLVED" })
    expect((await reopenComment({ commentId: comment.id })).structuredContent.data).toMatchObject({ status: "OPEN" })
  })
})

describe("comment MCP handlers: element pictures", () => {
  const ART = "55555555-5555-4555-8555-555555555555"
  const name = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
  const shot = `/api/artifacts/${ART}/comment-screenshots/${name}.jpg`
  const withPicture = (id: string, status = "OPEN", url = shot) => ({ ...comment, id, status, targetType: "ARTIFACT", elementAnchor: { artifactId: ART, screenshotUrl: url } })
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 1, 2])
  const images = (result: { content: { type: string }[] }) => result.content.filter((block) => block.type === "image") as unknown as { type: "image"; data: string; mimeType: string }[]

  it("get_comment returns the picture as image content, read from the comment's own workspace and artifact", async () => {
    core.getComment.mockResolvedValue(withPicture(comment.id))
    storage.get.mockResolvedValue(bytes)
    const result = await getCommentTool({ commentId: comment.id })
    expect(storage.get).toHaveBeenCalledWith(`artifact-comment-screenshots/${comment.workspaceId}/${ART}/${name}.jpg`)
    expect(images(result)).toEqual([{ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/jpeg" }])
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("picture of the element") })
    // The bytes ride only as image content, never inside structured data.
    expect(JSON.stringify(result.structuredContent)).not.toContain(Buffer.from(bytes).toString("base64"))
  })

  it("get_comment is plain text when there is no picture, it is gone from storage, or the URL is not ours", async () => {
    core.getComment.mockResolvedValue({ ...comment })
    expect(images(await getCommentTool({ commentId: comment.id }))).toHaveLength(0)
    core.getComment.mockResolvedValue(withPicture(comment.id))
    storage.get.mockResolvedValue(null)
    expect(images(await getCommentTool({ commentId: comment.id }))).toHaveLength(0)
    core.getComment.mockResolvedValue(withPicture(comment.id, "OPEN", "https://tracker.example/pixel.png"))
    expect(images(await getCommentTool({ commentId: comment.id }))).toHaveLength(0)
    expect(storage.get).toHaveBeenCalledTimes(1)
    storage.get.mockRejectedValue(new Error("storage down"))
    core.getComment.mockResolvedValue(withPicture(comment.id))
    expect((await getCommentTool({ commentId: comment.id })).structuredContent.ok).toBe(true)
  })

  it("list_comments attaches pictures, open threads first, capped, and counts the rest", async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`)
    core.listComments.mockResolvedValue([withPicture(ids[0], "RESOLVED"), ...ids.slice(1).map((id) => withPicture(id))])
    storage.get.mockResolvedValue(bytes)
    const result = await listCommentsTool({ workspaceId: comment.workspaceId, targetType: "ARTIFACT", targetId: ART })
    expect(images(result)).toHaveLength(LIST_COMMENTS_MAX_IMAGES)
    const labels = result.content.filter((block) => block.type === "text").map((block) => (block as { text: string }).text).join("\n")
    expect(labels).toContain(`comment ${ids[1]}`)
    expect(labels).not.toContain(`comment ${ids[0]}`)
    expect(labels).toMatch(/2 more not attached/)
    expect(result.structuredContent.data).toMatchObject({ count: 8 })
  })

  it("list_comments stays plain when no comment has a readable picture", async () => {
    core.listComments.mockResolvedValue([comment, withPicture("00000000-0000-4000-8000-000000000001")])
    storage.get.mockResolvedValue(null)
    const result = await listCommentsTool({ workspaceId: comment.workspaceId, targetType: "ARTIFACT", targetId: ART })
    expect(result.content).toHaveLength(1)
  })
})
