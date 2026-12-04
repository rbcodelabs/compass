import { createComment, deleteComment, getComment, listComments, setCommentStatus, updateCommentBody, type CommentStatus, type CommentTargetType } from "@/lib/comments"
import { getArtifactStorage } from "@/lib/artifact-storage"
import { readCommentScreenshot } from "@/lib/artifact-comment-screenshots"
import { fail, ok, okWithImage, okWithImages } from "@/lib/mcp-output"

type CommentRecord = NonNullable<Awaited<ReturnType<typeof getComment>>>

/** At most this many pictures ride along on one list_comments result; the rest are counted, not sent. */
export const LIST_COMMENTS_MAX_IMAGES = 6

/** The element picture stored with a comment, or null (none, not ours, or gone from storage). Never throws. */
async function commentScreenshot(comment: CommentRecord): Promise<Buffer | null> {
  const anchor = comment.elementAnchor
  if (!anchor?.screenshotUrl) return null
  const bytes = await readCommentScreenshot({ workspaceId: comment.workspaceId, artifactId: anchor.artifactId, screenshotUrl: anchor.screenshotUrl }, getArtifactStorage())
  return bytes ? Buffer.from(bytes) : null
}

const shape = (comment: NonNullable<Awaited<ReturnType<typeof getComment>>>) => ({ ...comment, createdAt: comment.createdAt.toISOString(), updatedAt: comment.updatedAt.toISOString() })

export async function addComment(input: { workspaceId: string; targetType: CommentTargetType; targetId: string; parentId?: string; body: string; authorName: string; slideIndex?: number }) {
  const { slideIndex, ...rest } = input
  if (slideIndex !== undefined && (input.targetType !== "ARTIFACT" || input.parentId)) return fail("slideIndex is only supported on a root ARTIFACT comment.")
  let comment
  try {
    // A slide comment from an agent is a whole-slide anchor: no selector, because
    // the agent is not looking at a rendered page to pick an element from.
    comment = await createComment({
      ...rest, parentId: input.parentId ?? null, authorType: "AGENT", source: "MCP",
      ...(slideIndex !== undefined ? { elementAnchor: { pageUrl: `artifact:${input.targetId}`, pagePath: `/slides/${slideIndex + 1}`, elementSelector: null, slideIndex } } : {}),
    })
  } catch (error) { return fail(error instanceof Error ? error.message : "Comment could not be created.") }
  if (!comment) return fail("Comment could not be created.")
  const data = shape(comment)
  return ok(`**Comment added**\nTarget: ${input.targetType} ${input.targetId}\nID: ${comment.id}`, data)
}

export async function listCommentsTool(input: { workspaceId: string; targetType: CommentTargetType; targetId: string; status?: CommentStatus }) {
  const comments = await listComments(input.workspaceId, input.targetType, input.targetId, input.status)
  const items = comments.map(shape)
  const summary = `${comments.length} comment${comments.length === 1 ? "" : "s"} on ${input.targetType} ${input.targetId}.`
  const withPicture = comments.filter((comment) => comment.elementAnchor?.screenshotUrl)
  if (withPicture.length === 0) return ok(summary, { items, count: items.length })
  // Open threads first, then oldest first (the list order), so the pictures an agent most needs are the ones that fit.
  const ordered = [...withPicture].sort((a, b) => Number(a.status === "RESOLVED") - Number(b.status === "RESOLVED"))
  const images: { label: string; data: Buffer; mimeType: string }[] = []
  for (const comment of ordered) {
    if (images.length >= LIST_COMMENTS_MAX_IMAGES) break
    const data = await commentScreenshot(comment)
    if (data) images.push({ label: `Picture of the element comment ${comment.id} is about:`, data, mimeType: "image/jpeg" })
  }
  if (images.length === 0) return ok(summary, { items, count: items.length })
  const omitted = withPicture.length - images.length
  const text = `${summary} ${images.length} picture${images.length === 1 ? "" : "s"} of the commented elements attached below${omitted > 0 ? ` (${omitted} more not attached; use get_comment for those)` : ""}.`
  return okWithImages(text, images, { items, count: items.length })
}

export async function getCommentTool({ commentId }: { commentId: string }) {
  const comment = await getComment(commentId)
  if (!comment) return fail(`Comment "${commentId}" not found.`)
  const picture = await commentScreenshot(comment)
  if (!picture) return ok(`${comment.body}\nID: ${comment.id}`, shape(comment))
  return okWithImage(`${comment.body}\nID: ${comment.id}\nA picture of the element this comment is about is attached.`, { data: picture, mimeType: "image/jpeg" }, shape(comment))
}

export async function updateComment({ commentId, body }: { commentId: string; body: string }) {
  const comment = await updateCommentBody(commentId, body)
  return comment ? ok(`**Comment updated**\nID: ${comment.id}`, shape(comment)) : fail(`Comment "${commentId}" not found.`)
}

export async function deleteCommentTool({ commentId }: { commentId: string }) {
  const result = await deleteComment(commentId)
  return result ? ok(`**Comment deleted**\nID: ${commentId}`, result) : fail(`Comment "${commentId}" not found.`)
}

async function changeStatus(commentId: string, status: CommentStatus) {
  const comment = await setCommentStatus(commentId, status)
  return comment ? ok(`**Comment ${status === "RESOLVED" ? "resolved" : "reopened"}**\nID: ${comment.id}`, shape(comment)) : fail(`Comment "${commentId}" not found.`)
}
export const resolveComment = ({ commentId }: { commentId: string }) => changeStatus(commentId, "RESOLVED")
export const reopenComment = ({ commentId }: { commentId: string }) => changeStatus(commentId, "OPEN")
