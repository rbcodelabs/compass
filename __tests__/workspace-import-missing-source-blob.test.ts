import { describe, expect, it } from "vitest"
import { BundleWriter, BUNDLE_FORMAT_VERSION, blobEntry, dataEntry, type BundleManifest } from "@/lib/workspace-export/bundle"
import { WorkspaceImportError, WorkspaceImportRecoveryRequired, importWorkspaceBundle } from "@/lib/workspace-export/import"
import type { BlobAdapters } from "@/lib/workspace-export/blobs"

const ORG_ID = "11111111-1111-4111-8111-111111111111"
const USER_ID = "22222222-2222-4222-8222-222222222222"
const SRC_WS_ID = "33333333-3333-4333-8333-333333333333"
const ARTIFACT_ID = "44444444-4444-4444-8444-444444444444"
const REV_PRESENT_ID = "55555555-5555-4555-8555-555555555555"
const REV_MISSING_ID = "66666666-6666-4666-8666-666666666666"
const DOC_ID = "77777777-7777-4777-8777-777777777777"

function buildBundle(opts: {
  revisions: Record<string, unknown>[]
  docs?: Record<string, unknown>[]
  manifestBlobs: BundleManifest["blobs"]
  zipBlobs: Array<{ store: "artifact" | "research"; key: string; bytes: Uint8Array }>
}): Uint8Array {
  const writer = new BundleWriter()
  writer.addText(
    dataEntry("Workspace", 0),
    JSON.stringify({ id: SRC_WS_ID, organizationId: ORG_ID, name: "Source", slug: "source" }) + "\n",
  )
  writer.addText(
    dataEntry("Artifact", 0),
    JSON.stringify({ id: ARTIFACT_ID, workspaceId: SRC_WS_ID, title: "Demo", kind: "DOCUMENT", sourceType: "UPLOAD" }) + "\n",
  )
  if (opts.revisions.length > 0) {
    writer.addText(
      dataEntry("ArtifactRevision", 0),
      opts.revisions.map((r) => JSON.stringify(r)).join("\n") + "\n",
    )
  }
  if (opts.docs && opts.docs.length > 0) {
    writer.addText(
      dataEntry("Doc", 0),
      opts.docs.map((d) => JSON.stringify(d)).join("\n") + "\n",
    )
  }
  for (const b of opts.zipBlobs) {
    writer.add(blobEntry(b.store, b.key), b.bytes, false)
  }
  const manifest: BundleManifest = {
    formatVersion: BUNDLE_FORMAT_VERSION,
    exportId: "export-test-1",
    exportedAt: "2026-12-03T00:00:00.000Z",
    tier: "core",
    source: { workspaceId: SRC_WS_ID, organizationId: ORG_ID, slug: "source", name: "Source" },
    counts: {
      Workspace: 1,
      Artifact: 1,
      ArtifactRevision: opts.revisions.length,
      Doc: opts.docs?.length ?? 0,
    },
    users: [],
    scoringModels: [],
    blobs: opts.manifestBlobs,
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

function makeFakeClient() {
  const inserted: Record<string, Record<string, unknown>[]> = {}
  const makeDelegate = (name: string) => ({
    count: async (args?: { where?: { slug?: string; id?: { in?: string[] } } }) => {
      if (args?.where && "slug" in args.where) return 0
      const rows = inserted[name] ?? []
      const ids = args?.where?.id?.in
      if (ids) return rows.filter((r) => typeof r.id === "string" && ids.includes(r.id)).length
      return rows.length
    },
    findMany: async () => (name === "organization" ? [{ id: ORG_ID }] : []),
    aggregate: async () => ({ _max: { seqNumber: null } }),
    create: async ({ data }: { data: Record<string, unknown> }) => {
      inserted[name] = inserted[name] ?? []
      inserted[name].push(data)
      return data
    },
    createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
      inserted[name] = inserted[name] ?? []
      inserted[name].push(...data)
      return { count: data.length }
    },
    deleteMany: async () => ({ count: 0 }),
  })
  const proxy = new Proxy(
    {
      $executeRawUnsafe: async () => 0,
      $queryRawUnsafe: async () => [],
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(proxy),
    },
    {
      get(target, prop: string) {
        if (prop in target) return (target as Record<string, unknown>)[prop]
        return makeDelegate(prop)
      },
    },
  )
  return { client: proxy, inserted }
}

function makeMemoryBlobs(opts?: { corruptReadback?: boolean }): BlobAdapters {
  const store = new Map<string, Uint8Array>()
  const adapter = {
    async put(pathname: string, bytes: Uint8Array) {
      store.set(pathname, bytes)
      return { pathname, created: true }
    },
    async get(pathname: string) {
      const b = store.get(pathname)
      if (!b) return null
      return opts?.corruptReadback ? new Uint8Array([0xff]) : b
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

describe("workspace import handling of missing-from-bundle vs unverified private assets", () => {
  it("drops unbacked ArtifactRevision.blobPathname, clears missing thumbnailPathname, warns on missing Doc image, and still imports", async () => {
    const presentKey = `artifacts/${SRC_WS_ID}/present.html`
    const missingBlobKey = `artifacts/${SRC_WS_ID}/missing.html`
    const missingThumbKey = `artifacts/${SRC_WS_ID}/missing-thumb.png`

    const zip = buildBundle({
      revisions: [
        {
          id: REV_PRESENT_ID,
          artifactId: ARTIFACT_ID,
          revisionNumber: 1,
          blobPathname: presentKey,
          thumbnailPathname: missingThumbKey,
        },
        {
          id: REV_MISSING_ID,
          artifactId: ARTIFACT_ID,
          revisionNumber: 2,
          blobPathname: missingBlobKey,
        },
      ],
      docs: [
        {
          id: DOC_ID,
          workspaceId: SRC_WS_ID,
          title: "Spec",
          content: `![missing](/api/docs/images/${SRC_WS_ID}/gone.png)`,
        },
      ],
      manifestBlobs: [{ store: "artifact", key: presentKey, contentType: "text/html; charset=utf-8" }],
      zipBlobs: [{ store: "artifact", key: presentKey, bytes: new TextEncoder().encode("<p>ok</p>") }],
    })

    const { client, inserted } = makeFakeClient()
    const report = await importWorkspaceBundle(client, zip, {
      organizationId: ORG_ID,
      importerUserId: USER_ID,
      blobs: makeMemoryBlobs(),
      journal: {
        reserve: async (_store, logical) => `physical/${logical}`,
        verify: async () => undefined,
      },
    })

    expect(report.blobsCopied).toBe(1)
    expect(inserted.artifactRevision).toHaveLength(1)
    expect(inserted.artifactRevision[0].revisionNumber).toBe(1)
    expect(inserted.artifactRevision[0].thumbnailPathname).toBeNull()
    expect(inserted.doc).toHaveLength(1)
    expect(report.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Cleared ArtifactRevision.thumbnailPathname"),
        expect.stringContaining("Skipped ArtifactRevision row because its blobPathname"),
        expect.stringContaining("Document image gone.png was not included in the bundle"),
      ]),
    )
  })

  it("still aborts when a blob WAS declared in manifest.blobs but its bytes are missing from the ZIP", async () => {
    const declaredMissingKey = `artifacts/${SRC_WS_ID}/declared-but-absent.html`
    const zip = buildBundle({
      revisions: [
        {
          id: REV_MISSING_ID,
          artifactId: ARTIFACT_ID,
          revisionNumber: 1,
          blobPathname: declaredMissingKey,
        },
      ],
      manifestBlobs: [{ store: "artifact", key: declaredMissingKey, contentType: "text/html; charset=utf-8" }],
      zipBlobs: [],
    })

    const { client } = makeFakeClient()
    await expect(
      importWorkspaceBundle(client, zip, {
        organizationId: ORG_ID,
        importerUserId: USER_ID,
        blobs: makeMemoryBlobs(),
        journal: {
          reserve: async (_store, logical) => `physical/${logical}`,
          verify: async () => undefined,
        },
      }),
    ).rejects.toThrow(WorkspaceImportError)
  })

  it("still aborts when a declared blob fails storage readback verification", async () => {
    const presentKey = `artifacts/${SRC_WS_ID}/corrupt.html`
    const zip = buildBundle({
      revisions: [
        {
          id: REV_PRESENT_ID,
          artifactId: ARTIFACT_ID,
          revisionNumber: 1,
          blobPathname: presentKey,
        },
      ],
      manifestBlobs: [{ store: "artifact", key: presentKey, contentType: "text/html; charset=utf-8" }],
      zipBlobs: [{ store: "artifact", key: presentKey, bytes: new TextEncoder().encode("<p>ok</p>") }],
    })

    const { client } = makeFakeClient()
    await expect(
      importWorkspaceBundle(client, zip, {
        organizationId: ORG_ID,
        importerUserId: USER_ID,
        blobs: makeMemoryBlobs({ corruptReadback: true }),
        journal: {
          reserve: async (_store, logical) => `physical/${logical}`,
          verify: async () => undefined,
        },
      }),
    ).rejects.toThrow(WorkspaceImportRecoveryRequired)
  })
})
