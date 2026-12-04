// Server half of artifact comment screenshots: store the bytes privately and read them back.
//
// Stored in the private artifact store (never the public file store), under a key built only from
// ids the server resolved. Served by app/api/artifacts/[artifactId]/comment-screenshots/[name] to
// workspace members, and returned to agents by the get_comment / list_comments MCP tools.

import { randomUUID } from "node:crypto"
import type { ArtifactStorage } from "@/lib/artifact-storage"
import {
  COMMENT_SCREENSHOT_MAX_BYTES,
  commentScreenshotReadUrl,
  parseCommentScreenshotUrl,
} from "@/lib/artifact-comment-screenshot"

export class CommentScreenshotError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = "CommentScreenshotError"
  }
}

export function commentScreenshotPathname(workspaceId: string, artifactId: string, name: string): string {
  return `artifact-comment-screenshots/${workspaceId}/${artifactId}/${name}.jpg`
}

/** `data:image/jpeg;base64,…` to bytes. JPEG only, size checked before and after decoding, magic bytes verified. */
export function decodeCommentScreenshot(dataUrl: unknown): Buffer {
  const match = typeof dataUrl === "string" ? /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl) : null
  if (!match) throw new CommentScreenshotError(400, "Screenshot must be a base64 JPEG data URL.")
  const base64 = match[1]
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0
  const expected = Math.floor((base64.length * 3) / 4) - padding
  if (expected > COMMENT_SCREENSHOT_MAX_BYTES) throw new CommentScreenshotError(413, "Screenshot is too large.")
  const bytes = Buffer.from(base64, "base64")
  if (bytes.length < 4 || bytes.length !== expected) throw new CommentScreenshotError(400, "Screenshot must be a base64 JPEG data URL.")
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new CommentScreenshotError(400, "Screenshot is not a JPEG image.")
  return bytes
}

/** Stores a capture for an artifact and returns the read URL a comment may later point at. */
export async function storeCommentScreenshot(
  input: { workspaceId: string; artifactId: string; dataUrl: unknown },
  storage: Pick<ArtifactStorage, "put">,
): Promise<{ url: string }> {
  const bytes = decodeCommentScreenshot(input.dataUrl)
  const artifactId = input.artifactId.toLowerCase()
  const name = randomUUID()
  await storage.put(commentScreenshotPathname(input.workspaceId, artifactId, name), bytes, "image/jpeg", { overwrite: false })
  return { url: commentScreenshotReadUrl(artifactId, name) }
}

/**
 * The bytes behind a comment's screenshot URL, or null. The URL must have exactly the shape this
 * module writes, name the expected artifact, and the object must exist under that artifact's key in
 * that workspace. Nothing in the URL chooses a path outside that key.
 */
export async function readCommentScreenshot(
  input: { workspaceId: string; artifactId: string; screenshotUrl: unknown },
  storage: Pick<ArtifactStorage, "get">,
): Promise<Uint8Array | null> {
  const parsed = parseCommentScreenshotUrl(input.screenshotUrl)
  if (!parsed || parsed.artifactId !== input.artifactId.toLowerCase()) return null
  try {
    return await storage.get(commentScreenshotPathname(input.workspaceId, parsed.artifactId, parsed.name))
  } catch {
    return null
  }
}

/** Whether a `screenshotUrl` submitted with a comment points at a file Compass stored for this artifact in this workspace. */
export async function isStoredCommentScreenshot(
  input: { workspaceId: string; artifactId: string; screenshotUrl: unknown },
  storage: Pick<ArtifactStorage, "get">,
): Promise<boolean> {
  return (await readCommentScreenshot(input, storage)) !== null
}
