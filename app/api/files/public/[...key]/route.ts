import { NextRequest } from "next/server"
import { s3BackendSelected } from "@/lib/storage/config"
import { keyFromSegments, parseSingleRange } from "@/lib/storage/public-route"
import { getPublicObject, headPublicObject } from "@/lib/storage/s3"
import { S3StorageError } from "@/lib/storage/s3-errors"

/**
 * GET/HEAD /api/files/public/<key> -- the S3 backend's stand-in for a public Vercel Blob URL.
 *
 * Served ONLY when `COMPASS_STORAGE_BACKEND=s3` (checked here, in code, on every request: any other deployment answers 404
 * whatever else is configured).
 *
 * No session is required, on purpose: a Blob URL for these objects is already readable by anyone holding it (feedback
 * attachments in the public portal, the workspace logo on the portal, embed element screenshots). The exposure is kept the
 * same, not widened:
 *
 *  - Only the `public` store is addressable. Private stores (artifacts, packs, research, agent sessions) have their own
 *    authorized routes and never come through here; there is no `/api/files/<other-store>/...`.
 *  - Only keys of a shape the server mints are served (lib/public-file-keys.ts): a fixed prefix, then a server-generated
 *    UUID, matched case-sensitively as a whole key. A client-supplied pathname can never produce one (the store always mints
 *    the UUID). Anything else is a 404, indistinguishable from a missing object.
 *  - The key is validated segment by segment before it is joined, so `.`, `..`, empty segments, backslashes, control
 *    characters and encoded separators never reach S3. The query string is never read.
 *  - The read is pinned to the `public/` prefix inside lib/storage/s3.ts, so even a validation bug could not reach another
 *    prefix. The server fetches nothing from a caller-supplied URL: the only outbound call is S3 GetObject/HeadObject for the
 *    validated key.
 *
 * Layers: proxy.ts lets exactly this key shape through (lib/route-access.ts, isPublicFilePath); this handler re-validates; the
 * bucket stays private.
 *
 * Active content: objects here are user-supplied. Only raster/SVG images render inline; everything else downloads
 * (`Content-Disposition: attachment`). `Content-Security-Policy: sandbox` gives even an SVG opened directly an opaque origin
 * with no script, so it cannot touch Compass cookies; `nosniff` stops type guessing.
 *
 * Caching: `Cache-Control: no-cache` plus the object's ETag. A copy may be kept, but must be revalidated on every use, and a
 * revalidation is passed to S3 as a conditional GET (`If-None-Match`), so an unchanged file costs a function call and a 304,
 * not a transfer. `no-store` was the stricter alternative: it removes even that saving (every view downloads the whole file
 * through the function) and buys nothing here, because a stale copy can only be served after revalidation fails. A file
 * that is later deleted (a separate change) therefore stops being served on the next revalidation. CORP is `same-site`, and
 * `cross-origin` only for embed screenshots, which are shown on pages Compass does not control. No CORS headers are sent:
 * images load without them.
 */

export const runtime = "nodejs"

const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"])

type Params = { key: string[] }

function notFound(): Response {
  return new Response(JSON.stringify({ error: "Not found" }), {
    status: 404,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  })
}

function baseName(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1)
}

function safeHeaders(key: string, storedType: string | undefined, etag: string | undefined): Headers {
  const mime = (storedType ?? "").split(";")[0]!.trim().toLowerCase()
  const inline = INLINE_TYPES.has(mime)
  const headers = new Headers()
  headers.set("Content-Type", inline ? mime : "application/octet-stream")
  headers.set("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${baseName(key)}"`)
  headers.set("X-Content-Type-Options", "nosniff")
  headers.set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:")
  headers.set("Referrer-Policy", "no-referrer")
  headers.set("Cross-Origin-Resource-Policy", key.startsWith("embed-feedback/") ? "cross-origin" : "same-site")
  headers.set("Cache-Control", "no-cache")
  headers.set("Accept-Ranges", "bytes")
  if (etag) headers.set("ETag", etag)
  return headers
}

async function handle(request: NextRequest, context: { params: Promise<Params> }, headOnly: boolean): Promise<Response> {
  // Backend gate, in code: only an explicit S3 selection serves anything.
  if (!s3BackendSelected()) return notFound()
  const key = keyFromSegments((await context.params).key)
  if (!key) return notFound()
  try {
    if (headOnly) {
      const head = await headPublicObject(key)
      if (!head) return notFound()
      const headers = safeHeaders(key, head.contentType, head.etag)
      if (head.contentLength !== undefined) headers.set("Content-Length", String(head.contentLength))
      if (head.etag && request.headers.get("if-none-match") === head.etag) return new Response(null, { status: 304, headers })
      return new Response(null, { status: 200, headers })
    }

    const range = parseSingleRange(request.headers.get("range"))
    const ifNoneMatch = request.headers.get("if-none-match")
    const read = await getPublicObject(key, {
      ...(range ? { range } : {}),
      ...(ifNoneMatch ? { ifNoneMatch } : {}),
    })
    if (read.kind === "not-found") return notFound()
    if (read.kind === "not-modified") {
      const headers = safeHeaders(key, undefined, read.etag)
      headers.delete("Content-Type")
      headers.delete("Content-Disposition")
      return new Response(null, { status: 304, headers })
    }
    if (read.kind === "invalid-range") {
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */*", "Cache-Control": "no-store" } })
    }
    const { result } = read
    if (!result.Body) return notFound()
    const headers = safeHeaders(key, result.ContentType, result.ETag)
    if (result.ContentLength !== undefined) headers.set("Content-Length", String(result.ContentLength))
    const partial = Boolean(result.ContentRange)
    if (result.ContentRange) headers.set("Content-Range", result.ContentRange)
    return new Response(result.Body.transformToWebStream(), { status: partial ? 206 : 200, headers })
  } catch (error) {
    // Redacted on purpose: never the bucket, the key or a request id. An access-denied is NOT a missing file; it is logged as
    // the misconfiguration it is (the message names the permission to check) and answered with a plain 502.
    console.error("Public file read failed:", error instanceof S3StorageError ? error.message : "unexpected error")
    return new Response(JSON.stringify({ error: "File unavailable" }), {
      status: 502,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    })
  }
}

export async function GET(request: NextRequest, context: { params: Promise<Params> }) {
  return handle(request, context, false)
}

export async function HEAD(request: NextRequest, context: { params: Promise<Params> }) {
  return handle(request, context, true)
}
