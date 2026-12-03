import { createHash } from "node:crypto"
import { hostname } from "node:os"
import { del, get, put } from "@vercel/blob"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { resolveStorageBackend } from "@/lib/storage/config"
import { createS3Storage, s3ProviderIdentity } from "@/lib/storage/s3"

export interface ArtifactStorage {
  /**
   * With `{ overwrite: false }` an existing object is left untouched and `created: false` is returned, so a caller
   * can tell which objects it created itself (and so may later delete). `created` is only reported in that mode.
   */
  put(
    pathname: string,
    bytes: Uint8Array,
    contentType?: string,
    options?: { overwrite?: boolean },
  ): Promise<{ pathname: string; created?: boolean }>
  get(pathname: string): Promise<Uint8Array | null>
  /**
   * Streaming read: the object is never buffered here, so a large file is not subject to the memory limits of reading it
   * whole. `size` is the stored length when the backend knows it. Null when the object does not exist. Optional: only
   * the S3 backend provides it today, so callers must handle its absence.
   */
  getStream?(pathname: string): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null } | null>
  /**
   * Make a staged direct upload single-use with a claim that cannot be undone. Only a store that cannot delete (S3) has it;
   * elsewhere a staged upload is made single-use by deleting it once consumed. Optional, so callers must handle its absence.
   */
  claimStagedUpload?(pathname: string): Promise<() => Promise<void>>
  del(pathname: string): Promise<void>
}

const LOCAL_ROOT = path.join("/tmp", "compass-artifacts")

function localPath(pathname: string): string {
  const normalized = path.posix.normalize(pathname).replace(/^\/+/, "")
  if (normalized.startsWith("..")) throw new Error("Invalid artifact storage path")
  return path.join(LOCAL_ROOT, normalized)
}

const localStorage: ArtifactStorage = {
  async put(pathname, bytes, _contentType, options) {
    const target = localPath(pathname)
    await mkdir(path.dirname(target), { recursive: true })
    if (options?.overwrite === false) {
      try {
        await writeFile(target, bytes, { flag: "wx" })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return { pathname, created: false }
        throw error
      }
      return { pathname, created: true }
    }
    await writeFile(target, bytes)
    return { pathname }
  },
  async get(pathname) {
    try {
      return new Uint8Array(await readFile(localPath(pathname)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
  },
  async del(pathname) {
    await rm(localPath(pathname), { force: true })
  },
}

function createVercelBlobStorage(token: string | (() => string)): ArtifactStorage {
  const tokenOptions = () => ({ token: typeof token === "function" ? token() : token })
  return {
    async put(pathname, bytes, contentType = "text/html; charset=utf-8", options) {
      const noOverwrite = options?.overwrite === false
      try {
        const result = await put(pathname, Buffer.from(bytes), {
          access: "private",
          contentType,
          addRandomSuffix: false,
          ...(noOverwrite ? { allowOverwrite: false } : {}),
          ...tokenOptions(),
        })
        return noOverwrite ? { pathname: result.pathname, created: true } : { pathname: result.pathname }
      } catch (error) {
        if (noOverwrite && /already exists/i.test((error as Error | null)?.message ?? "")) return { pathname, created: false }
        throw error
      }
    },
    async get(pathname) {
      const result = await get(pathname, { access: "private", useCache: false, ...tokenOptions() })
      if (!result || result.statusCode !== 200) return null
      return new Uint8Array(await new Response(result.stream).arrayBuffer())
    },
    async del(pathname) {
      await del(pathname, tokenOptions())
    },
  }
}

/**
 * Local disk storage is for development and self-hosted/E2E runs only. A Vercel
 * deployment (VERCEL is set) must always use Blob: its /tmp is per-instance and
 * ephemeral, and production on plain Postgres also sets DATABASE_URL, so that
 * variable alone cannot mean "local dev".
 */
export function shouldUseLocalStorage(): boolean {
  return Boolean(process.env.DATABASE_URL) && !process.env.VERCEL
}

/** Local development uses private filesystem storage; deployed environments
 * use authenticated private Vercel Blob. The interface is injected in tests. */
function rawArtifactStorage(): ArtifactStorage {
  // Explicit opt-in only (COMPASS_STORAGE_BACKEND=s3). Unset leaves everything below exactly as it was.
  if (resolveStorageBackend() === "s3") return createS3Storage("artifacts")
  if (shouldUseLocalStorage()) return localStorage
  // Resolve only for actual I/O, so deleting a workspace without HTML artifacts
  // does not require Blob configuration. Never inherit the public image token.
  return createVercelBlobStorage(() => {
    const token = process.env.ARTIFACT_BLOB_READ_WRITE_TOKEN?.trim()
    if (!token) throw new Error("Private artifact storage is not configured")
    return token
  })
}

/** Packs must never inherit the project's general (potentially public) store. */
export function getCapabilityPackArtifactStorage(): ArtifactStorage {
  if (resolveStorageBackend() === "s3") return createS3Storage("capability-packs")
  if (shouldUseLocalStorage()) return localStorage
  const token = process.env.CAPABILITY_PACK_BLOB_READ_WRITE_TOKEN?.trim()
  if (!token) throw new Error("Private capability pack storage is not configured")
  // @vercel/blob 2.4.1 prioritizes explicit token over ambient OIDC/store IDs.
  return createVercelBlobStorage(token)
}

function rawResearchStorage(): ArtifactStorage {
  if (resolveStorageBackend() === "s3") return createS3Storage("research")
  if (shouldUseLocalStorage()) return localStorage
  const token = process.env.RESEARCH_BLOB_READ_WRITE_TOKEN?.trim()
  if (!token) throw new Error("Research Blob storage is not configured")
  return createVercelBlobStorage(token)
}

/**
 * Agent SDK session transcripts (one private object per conversation revision).
 * Its own store and token: a transcript holds tool results from a user's workspace,
 * so it must never share a store (or a token's blast radius) with public assets.
 */
export function getAgentSessionStorage(): ArtifactStorage {
  if (resolveStorageBackend() === "s3") return createS3Storage("agent-sessions")
  if (shouldUseLocalStorage()) return localStorage
  const token = process.env.AGENT_SESSION_BLOB_READ_WRITE_TOKEN?.trim()
  if (!token) throw new Error("Agent session storage is not configured")
  return createVercelBlobStorage(token)
}

/** Whether a session transcript can be stored at all on this deployment. */
export function agentSessionStorageConfigured(): boolean {
  if (resolveStorageBackend() === "s3") return Boolean(process.env.COMPASS_S3_BUCKET?.trim())
  return Boolean(shouldUseLocalStorage() || process.env.AGENT_SESSION_BLOB_READ_WRITE_TOKEN?.trim())
}


export function privateProviderIdentity(store: "artifact" | "research") {
  if (resolveStorageBackend() === "s3") return s3ProviderIdentity(store)
  if (shouldUseLocalStorage()) return { provider: "disk", namespace: hostname() + ":" + LOCAL_ROOT }
  const token = store === "artifact" ? process.env.ARTIFACT_BLOB_READ_WRITE_TOKEN : process.env.RESEARCH_BLOB_READ_WRITE_TOKEN
  const id = token?.trim().match(/^vercel_blob_rw_([a-zA-Z0-9-]+)_/i)?.[1]
  if (!id) throw new Error("Private provider namespace is unavailable")
  return { provider: "blob", namespace: id.toLowerCase() }
}

function mappedStorage(provider: ArtifactStorage, store: "artifact" | "research"): ArtifactStorage {
  async function resolve(path: string) {
    const [root, workspaceId] = path.split("/")
    if (!(store === "research" ? root === "research" : root === "docs" || root === "artifacts")) return null
    if (!workspaceId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(workspaceId)) return null
    const [{ default: getPrisma }, { lookupImportAssetMapping }] = await Promise.all([
      import("@/lib/db"), import("@/lib/workspace-export/asset-journal"),
    ])
    return await lookupImportAssetMapping(getPrisma(), workspaceId, store, path, () => privateProviderIdentity(store))
  }
  return {
    async put(path, bytes, contentType, options) {
      const mapping = await resolve(path)
      if (mapping) {
        if (options?.overwrite !== false) throw new Error("Cannot overwrite a published import asset")
        if (createHash("sha256").update(bytes).digest("hex") !== mapping.digest) {
          if (await provider.get(mapping.path)) return { pathname: path, created: false }
          throw new Error("Recreated import asset differs from its verified content")
        }
        const result = await provider.put(mapping.path, bytes, contentType, options)
        return { pathname: path, created: result.created }
      }
      return provider.put(path, bytes, contentType, options)
    },
    async get(path) { return provider.get((await resolve(path))?.path ?? path) },
    ...(provider.getStream ? { async getStream(path: string) { return provider.getStream!((await resolve(path))?.path ?? path) } } : {}),
    // Staging paths are never journaled, so the claim goes straight to the provider.
    ...(provider.claimStagedUpload ? { claimStagedUpload: (path: string) => provider.claimStagedUpload!(path) } : {}),
    async del(path) { await provider.del((await resolve(path))?.path ?? path) },
  }
}

export function getArtifactStorage(): ArtifactStorage {
  return mappedStorage(rawArtifactStorage(), "artifact")
}

export function getResearchArtifactStorage(): ArtifactStorage {
  return mappedStorage(rawResearchStorage(), "research")
}
