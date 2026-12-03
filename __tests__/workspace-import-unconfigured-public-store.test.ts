import { afterEach, describe, expect, it, vi } from "vitest"
import { BundleWriter, BUNDLE_FORMAT_VERSION, blobEntry, dataEntry, type BundleManifest } from "@/lib/workspace-export/bundle"
import { importWorkspaceBundle } from "@/lib/workspace-export/import"
import type { BlobAdapters } from "@/lib/workspace-export/blobs"

const ORG_ID = "11111111-1111-4111-8111-111111111111"
const USER_ID = "22222222-2222-4222-8222-222222222222"
const SRC_WS_ID = "33333333-3333-4333-8333-333333333333"
const FEEDBACK_ID = "44444444-4444-4444-8444-444444444444"
const ATT_1_ID = "55555555-5555-4555-8555-555555555555"
const ATT_2_ID = "66666666-6666-4666-8666-666666666666"

function buildFeedbackBundle(): Uint8Array {
  const writer = new BundleWriter()
  writer.addText(
    dataEntry("Workspace", 0),
    JSON.stringify({ id: SRC_WS_ID, organizationId: ORG_ID, name: "Source", slug: "source" }) + "\n",
  )
  writer.addText(
    dataEntry("FeedbackItem", 0),
    JSON.stringify({ id: FEEDBACK_ID, workspaceId: SRC_WS_ID, title: "Bug report", description: "Has attachments" }) + "\n",
  )
  writer.addText(
    dataEntry("FeedbackAttachment", 0),
    [
      JSON.stringify({
        id: ATT_1_ID,
        feedbackItemId: FEEDBACK_ID,
        filename: "shot1.png",
        fileType: "image/png",
        fileSize: 4,
        url: `https://abc123.public.blob.vercel-storage.com/feedback/${SRC_WS_ID}/1-shot1.png`,
      }),
      JSON.stringify({
        id: ATT_2_ID,
        feedbackItemId: FEEDBACK_ID,
        filename: "shot2.png",
        fileType: "image/png",
        fileSize: 4,
        url: `https://abc123.public.blob.vercel-storage.com/feedback/${SRC_WS_ID}/2-shot2.png`,
      }),
    ].join("\n") + "\n",
  )
  writer.add(blobEntry("feedback", ATT_1_ID), new Uint8Array([1, 2, 3, 4]), false)
  const manifest: BundleManifest = {
    formatVersion: BUNDLE_FORMAT_VERSION,
    exportId: "export-feedback-test-1",
    exportedAt: "2026-12-03T00:00:00.000Z",
    tier: "core",
    source: { workspaceId: SRC_WS_ID, organizationId: ORG_ID, slug: "source", name: "Source" },
    counts: { Workspace: 1, FeedbackItem: 1, FeedbackAttachment: 2 },
    users: [],
    scoringModels: [],
    blobs: [{ store: "feedback", key: ATT_1_ID, contentType: "image/png" }],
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
    createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
      inserted[name] = inserted[name] ?? []
      inserted[name].push(...data)
      return { count: data.length }
    },
    updateMany: async () => ({ count: 0 }),
    deleteMany: async () => ({ count: 0 }),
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
  return { client, inserted }
}

function makeBlobs(opts?: { corruptPublicReadback?: boolean }): BlobAdapters {
  const noopPrivate = {
    async put(pathname: string) {
      return { pathname, created: true }
    },
    async get() {
      return null
    },
    async del() {},
  }
  return {
    artifact: noopPrivate,
    research: noopPrivate,
    fetchPublic: async () =>
      opts?.corruptPublicReadback ? { bytes: new Uint8Array([9, 9, 9, 9]), contentType: "image/png" } : null,
    putPublic: async (key) => `https://store123.public.blob.vercel-storage.com/${key}`,
    delPublic: async () => undefined,
  }
}

describe("workspace import FeedbackAttachment when public file storage is unconfigured", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("skips FeedbackAttachment rows with a count warning and imports the rest of the workspace when neither Blob nor S3 is configured", async () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "")
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")

    const { client, inserted } = makeFakeClient()
    const report = await importWorkspaceBundle(client, buildFeedbackBundle(), {
      organizationId: ORG_ID,
      importerUserId: USER_ID,
      blobs: makeBlobs(),
      journal: {
        reserve: async (_store, logical) => logical,
        verify: async () => undefined,
      },
    })

    expect(inserted.feedbackItem).toHaveLength(1)
    expect(inserted.feedbackAttachment ?? []).toHaveLength(0)
    expect(report.warnings).toEqual(
      expect.arrayContaining([
        "Skipped 2 feedback attachments because public file storage (Blob/S3) is not configured on this deployment",
      ]),
    )
  })

  it("still aborts on public asset verification failure when Blob storage IS configured", async () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_store123_secret")
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")

    const { client } = makeFakeClient()
    await expect(
      importWorkspaceBundle(client, buildFeedbackBundle(), {
        organizationId: ORG_ID,
        importerUserId: USER_ID,
        blobs: makeBlobs({ corruptPublicReadback: true }),
        journal: {
          reserve: async (_store, logical) => logical,
          verify: async () => undefined,
        },
      }),
    ).rejects.toThrow(/Public import asset verification failed/i)
  })
})
