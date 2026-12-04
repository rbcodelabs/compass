import { auth } from "@/auth"
import getPrisma from "@/lib/db"
import { getArtifactStorage } from "@/lib/artifact-storage"
import { resolveWorkspaceAccess } from "@/lib/workspace-context"
import { parseCommentScreenshotUrl, commentScreenshotReadUrl } from "@/lib/artifact-comment-screenshot"
import { commentScreenshotPathname } from "@/lib/artifact-comment-screenshots"

export const runtime = "nodejs"

/**
 * Serves a comment screenshot to a signed-in reader of the artifact's workspace (a member, or an
 * org member where the org grants read access, the same rule as the artifact page). Every miss is
 * a 404. The storage key never leaves this handler, and responses are private, no-store.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ artifactId: string; name: string }> }) {
  const notFound = () => Response.json({ error: "Not found" }, { status: 404 })
  const session = await auth()
  if (!session?.user?.id) return notFound()
  const { artifactId, name } = await params
  const parsed = parseCommentScreenshotUrl(commentScreenshotReadUrl(artifactId, name.replace(/\.jpg$/i, "")))
  if (!parsed || !/\.jpg$/i.test(name)) return notFound()

  const artifact = await getPrisma().artifact.findFirst({
    where: { id: parsed.artifactId },
    select: { workspaceId: true, workspace: { select: { slug: true, organization: { select: { slug: true } } } } },
  })
  if (!artifact?.workspace?.organization) return notFound()
  const access = await resolveWorkspaceAccess(artifact.workspace.organization.slug, artifact.workspace.slug, session.user.id)
  if (!access || access.workspaceId !== artifact.workspaceId) return notFound()

  const bytes = await getArtifactStorage().get(commentScreenshotPathname(artifact.workspaceId, parsed.artifactId, parsed.name))
  if (!bytes) return notFound()
  return new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, {
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": `inline; filename="comment-${parsed.name}.jpg"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  })
}
