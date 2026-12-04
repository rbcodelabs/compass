import { auth } from "@/auth"
import getPrisma from "@/lib/db"
import { getArtifactStorage } from "@/lib/artifact-storage"
import { COMMENT_SCREENSHOT_MAX_BODY_BYTES, isCommentScreenshotUuid } from "@/lib/artifact-comment-screenshot"
import { CommentScreenshotError, storeCommentScreenshot } from "@/lib/artifact-comment-screenshots"

export const runtime = "nodejs"

/**
 * Stores the screenshot a reviewer's browser took of the element they are commenting on, and
 * returns the URL to submit with the comment (`elementAnchor.screenshotUrl`).
 *
 * WRITES need workspace membership, not just read access: this spends the workspace's private
 * storage. Every miss that could reveal an id is a 404. The object path is built from the
 * artifact's own row, never from the request body.
 */
export async function POST(request: Request, { params }: { params: Promise<{ artifactId: string }> }) {
  const notFound = () => Response.json({ error: "Not found" }, { status: 404 })
  const session = await auth()
  if (!session?.user?.id) return notFound()
  const { artifactId } = await params
  if (!isCommentScreenshotUuid(artifactId)) return notFound()
  const normalizedArtifactId = artifactId.toLowerCase()

  const artifact = await getPrisma().artifact.findFirst({
    where: { id: normalizedArtifactId, workspace: { members: { some: { userId: session.user.id } } } },
    select: { workspaceId: true },
  })
  if (!artifact) return notFound()

  const declared = Number(request.headers.get("content-length") ?? 0)
  if (declared > COMMENT_SCREENSHOT_MAX_BODY_BYTES) return Response.json({ error: "Screenshot is too large." }, { status: 413 })
  const text = await request.text()
  if (text.length > COMMENT_SCREENSHOT_MAX_BODY_BYTES) return Response.json({ error: "Screenshot is too large." }, { status: 413 })
  let dataUrl: unknown
  try {
    dataUrl = (JSON.parse(text) as { dataUrl?: unknown })?.dataUrl
  } catch {
    return Response.json({ error: "Request body must be JSON." }, { status: 400 })
  }

  try {
    const stored = await storeCommentScreenshot({ workspaceId: artifact.workspaceId, artifactId: normalizedArtifactId, dataUrl }, getArtifactStorage())
    return Response.json(stored, { status: 201 })
  } catch (error) {
    if (error instanceof CommentScreenshotError) return Response.json({ error: error.message }, { status: error.status })
    console.error("Comment screenshot store failed:", error instanceof Error ? error.message : String(error))
    return Response.json({ error: "Screenshot could not be stored." }, { status: 502 })
  }
}

