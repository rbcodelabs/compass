import { describe, expect, it } from "vitest"
import { BundleWriter, BUNDLE_FORMAT_VERSION, blobEntry, dataEntry, type BundleManifest } from "@/lib/workspace-export/bundle"
import { WorkspaceImportError, importWorkspaceBundle } from "@/lib/workspace-export/import"
import type { BlobAdapters } from "@/lib/workspace-export/blobs"

const ORG_ID = "11111111-1111-4111-8111-111111111111"
const USER_ID = "22222222-2222-4222-8222-222222222222"
const SRC_WS_ID = "33333333-3333-4333-8333-333333333333"
const ARTIFACT_ID = "44444444-4444-4444-8444-444444444444"
const REV_ID = "55555555-5555-4555-8555-555555555555"
const DOC_ID = "66666666-6666-4666-8666-666666666666"

function p2014(message: string) {
  return Object.assign(new Error(message), { code: "P2014" })
}

function buildBundle(): Uint8Array {
  const blobKey = `artifacts/${SRC_WS_ID}/page.html`
  const writer = new BundleWriter()
  writer.addText(
    dataEntry("Workspace", 0),
    JSON.stringify({ id: SRC_WS_ID, organizationId: ORG_ID, name: "Source", slug: "source" }) + "\n",
  )
  writer.addText(
    dataEntry("Artifact", 0),
    JSON.stringify({
      id: ARTIFACT_ID,
      workspaceId: SRC_WS_ID,
      title: "Demo",
      kind: "DOCUMENT",
      sourceType: "HTML_UPLOAD",
      currentRevisionId: REV_ID,
    }) + "\n",
  )
  writer.addText(
    dataEntry("ArtifactRevision", 0),
    JSON.stringify({
      id: REV_ID,
      artifactId: ARTIFACT_ID,
      revisionNumber: 1,
      blobPathname: blobKey,
    }) + "\n",
  )
  // Trigger a failure AFTER Artifact + ArtifactRevision have been inserted:
  // DocVersion references an unverified document image.
  writer.addText(
    dataEntry("Doc", 0),
    JSON.stringify({ id: DOC_ID, workspaceId: SRC_WS_ID, title: "Spec", content: "ok" }) + "\n",
  )
  writer.addText(
    dataEntry("DocVersion", 0),
    JSON.stringify({
      id: "77777777-7777-4777-8777-777777777777",
      docId: DOC_ID,
      versionNumber: 1,
      content: `![missing](/api/docs/images/${SRC_WS_ID}/missing.png)`,
    }) + "\n",
  )
  writer.add(blobEntry("artifact", blobKey), new TextEncoder().encode("<p>ok</p>"), false)
  const manifest: BundleManifest = {
    formatVersion: BUNDLE_FORMAT_VERSION,
    exportId: "export-rollback-cycle-1",
    exportedAt: "2026-12-03T00:00:00.000Z",
    tier: "core",
    source: { workspaceId: SRC_WS_ID, organizationId: ORG_ID, slug: "source", name: "Source" },
    counts: { Workspace: 1, Artifact: 1, ArtifactRevision: 1, Doc: 1, DocVersion: 1 },
    users: [],
    scoringModels: [],
    blobs: [{ store: "artifact", key: blobKey, contentType: "text/html; charset=utf-8" }],
    warnings: [],
  }
  writer.addText("manifest.json", JSON.stringify(manifest))
  const chunks: Uint8Array[] = []
  for (const c of writer.end()) chunks.push(c)
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out
}

function makeRestrictClient() {
  const tables: Record<string, Record<string, unknown>[]> = {
    artifact: [],
    artifactRevision: [],
    doc: [],
    docVersion: [],
  }
  const makeDelegate = (name: string) => ({
    count: async (args?: { where?: { slug?: string; id?: { in?: string[] } } }) => {
      if (args?.where && "slug" in args.where) return 0
      const rows = tables[name] ?? []
      const ids = args?.where?.id?.in
      if (ids) return rows.filter((r) => typeof r.id === "string" && ids.includes(r.id)).length
      return rows.length
    },
    findMany: async (args?: { where?: { id?: { in?: string[] }; workspaceId?: string } }) => {
      if (name === "organization") return [{ id: ORG_ID }]
      const rows = tables[name] ?? []
      const ids = args?.where?.id?.in
      return rows.filter((r) => {
        if (ids && !ids.includes(String(r.id))) return false
        if (args?.where?.workspaceId && r.workspaceId !== args.where.workspaceId) return false
        return true
      })
    },
    aggregate: async () => ({ _max: { seqNumber: null } }),
    createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
      tables[name] = tables[name] ?? []
      tables[name].push(...data.map((row) => ({ ...row })))
      return { count: data.length }
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const rows = tables[name] ?? []
      let count = 0
      for (const row of rows) {
        if (where.workspaceId && row.workspaceId !== where.workspaceId) continue
        Object.assign(row, data)
        count++
      }
      return { count }
    },
    deleteMany: async ({ where }: { where: { id?: { in?: string[] }; workspaceId?: string } }) => {
      const rows = tables[name] ?? []
      const ids = where.id?.in
      const toDelete = rows.filter((r) => {
        if (ids && !ids.includes(String(r.id))) return false
        if (where.workspaceId && r.workspaceId !== where.workspaceId) return false
        return true
      })
      if (toDelete.length === 0) return { count: 0 }

      // Emulate Prisma relationMode="prisma" onDelete: Restrict mutual cycle:
      // 1) ArtifactRevision cannot be deleted while Artifact.currentRevisionId references it.
      if (name === "artifactRevision") {
        const revIds = new Set(toDelete.map((r) => String(r.id)))
        if (tables.artifact.some((a) => a.currentRevisionId && revIds.has(String(a.currentRevisionId)))) {
          throw p2014("CurrentArtifactRevision onDelete: Restrict")
        }
      }
      // 2) Artifact cannot be deleted while ArtifactRevision.artifactId references it.
      if (name === "artifact") {
        const artIds = new Set(toDelete.map((r) => String(r.id)))
        if (tables.artifactRevision.some((rev) => artIds.has(String(rev.artifactId)))) {
          throw p2014("ArtifactRevisions required relation")
        }
      }

      const deleteSet = new Set(toDelete)
      tables[name] = rows.filter((r) => !deleteSet.has(r))
      return { count: toDelete.length }
    },
  })
  const client = new Proxy(
    {
      $executeRawUnsafe: async () => 0,
      $queryRawUnsafe: async () => [],
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(client),
    },
    {
      get(target, prop: string) {
        if (prop in target) return (target as Record<string, unknown>)[prop]
        return makeDelegate(prop)
      },
    },
  )
  return { client, tables }
}

function makeMemoryBlobs(): BlobAdapters {
  const store = new Map<string, Uint8Array>()
  const adapter = {
    async put(pathname: string, bytes: Uint8Array) {
      store.set(pathname, bytes)
      return { pathname, created: true }
    },
    async get(pathname: string) {
      return store.get(pathname) ?? null
    },
    async del(pathname: string) {
      store.delete(pathname)
    },
  }
  return {
    artifact: adapter,
    research: adapter,
    fetchPublic: async () => null,
    putPublic: async (p) => `https://blob.example/${p}`,
    delPublic: async () => undefined,
  }
}

describe("rollbackImport mutual onDelete: Restrict cycle handling", () => {
  it("breaks Artifact.currentRevisionId cycle during rollback, removes both tables, and surfaces the original import error", async () => {
    const { client, tables } = makeRestrictClient()
    let rollbackCompleted = false

    await expect(
      importWorkspaceBundle(client, buildBundle(), {
        organizationId: ORG_ID,
        importerUserId: USER_ID,
        blobs: makeMemoryBlobs(),
        journal: {
          reserve: async (_store, logical) => `physical/${logical}`,
          verify: async () => undefined,
        },
        rollbackComplete: async () => {
          rollbackCompleted = true
        },
      }),
    ).rejects.toThrow(new WorkspaceImportError("Missing verified private asset for document image"))

    expect(rollbackCompleted).toBe(true)
    expect(tables.artifact).toHaveLength(0)
    expect(tables.artifactRevision).toHaveLength(0)
  })
})
