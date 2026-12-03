import { describe, expect, it, vi } from "vitest"
import { configureWorkspaceCapabilityPack, installCapabilityPack, removeWorkspaceCapabilityPack } from "@/lib/capability-pack-service"
const { fetchPack } = vi.hoisted(() => ({ fetchPack: vi.fn() }))
vi.mock("@/lib/capability-pack-github", () => ({ fetchGithubCapabilityPack: fetchPack }))
vi.mock("@/lib/artifact-storage", () => ({ getCapabilityPackArtifactStorage: () => { throw new Error("unexpected default storage") } }))

type Args = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
// Minimal in-memory stand-in for the three capability-pack tables, covering only the calls these services make.
function memoryDb() {
  const packs: Args[] = [], versions: Args[] = [], attachments: Args[] = []
  let n = 0
  const id = (prefix: string) => `${prefix}${++n}`
  const prisma = {
    capabilityPack: {
      upsert: async ({ where, create }: Args) => {
        const key = where.workspaceId_packId_sourceKey
        const found: Args | undefined = packs.find((p) => p.workspaceId === key.workspaceId && p.packId === key.packId && p.sourceKey === key.sourceKey)
        if (found) return found; const row = { id: id("p"), ...create }; packs.push(row)
        return row
      },
    },
    capabilityPackVersion: {
      upsert: async ({ where, update, create }: Args) => {
        const key = where.capabilityPackId_semanticVersion_sourceCommit
        const row = versions.find((v) => v.capabilityPackId === key.capabilityPackId && v.semanticVersion === key.semanticVersion && v.sourceCommit === key.sourceCommit)
        if (row) return Object.assign(row, update)
        const made = { id: id("v"), ...create }; versions.push(made); return made
      },
      findFirst: async ({ where }: Args) => {
        const v = versions.find((x) => x.id === where.id)
        const p = v && packs.find((x) => x.id === v.capabilityPackId && x.workspaceId === where.capabilityPack.workspaceId)
        return v && p ? { ...v, capabilityPack: p } : null
      },
    },
    workspaceCapabilityPack: {
      upsert: async ({ where, update, create }: Args) => {
        const key = where.workspaceId_capabilityPackId
        const row = attachments.find((a) => a.workspaceId === key.workspaceId && a.capabilityPackId === key.capabilityPackId)
        if (row) return Object.assign(row, update)
        const made = { id: id("a"), ...create }; attachments.push(made); return made
      },
      deleteMany: async ({ where }: Args) => {
        const keep = attachments.filter((a) => !(a.workspaceId === where.workspaceId && a.capabilityPackId === where.capabilityPackId))
        const count = attachments.length - keep.length
        attachments.splice(0, attachments.length, ...keep)
        return { count }
      },
    },
  }
  return { prisma: prisma as never, packs, versions, attachments }
}

const source = { repositoryUrl: "https://github.com/example/skills", commitSha: "a".repeat(40), packPath: "packs/sample" }
function files() {
  return new Map([
    ["compass-pack.json", Buffer.from(JSON.stringify({ schemaVersion: 1, id: "sample", displayName: "Sample", version: "1.0.0", sdkCompatibility: "0.3.224", requiredHostCapabilities: [], skills: [{ id: "sample", path: "skills/sample/SKILL.md" }] }))],
    ["skills/sample/SKILL.md", Buffer.from("---\nname: sample\ndescription: sample\n---\nInstructions")],
  ])
}
function memoryStorage() {
  const objects = new Map<string, Uint8Array>()
  return { objects, storage: { put: async (k: string, b: Uint8Array) => { objects.set(k, b); return { pathname: k } }, get: async (k: string) => objects.get(k) ?? null, del: async (k: string) => { objects.delete(k) } } as never }
}
const install = (db: ReturnType<typeof memoryDb>, storage: never, workspaceId: string) =>
  installCapabilityPack({ ...source, workspaceId, createdById: "user" }, { prisma: db.prisma, storage })
async function installAndAttach(db: ReturnType<typeof memoryDb>, mem: ReturnType<typeof memoryStorage>, workspaceId: string) {
  const version = await install(db, mem.storage, workspaceId)
  await configureWorkspaceCapabilityPack({ workspaceId, packVersionId: version.id, enabledSkillIds: ["sample"], enabled: true }, db.prisma, mem.storage)
  return version
}

describe("removeWorkspaceCapabilityPack", () => {
  it("deletes only the workspace attachment and leaves the shared pack, version and archive", async () => {
    fetchPack.mockResolvedValue(files())
    const db = memoryDb(), mem = memoryStorage()
    const version = await installAndAttach(db, mem, "ws-1")
    expect(db.attachments).toHaveLength(1)
    await expect(removeWorkspaceCapabilityPack({ workspaceId: "ws-1", packVersionId: version.id }, db.prisma)).resolves.toEqual({ removed: 1 })
    expect(db.attachments).toHaveLength(0)
    expect(db.packs).toHaveLength(1)
    expect(db.versions).toHaveLength(1)
    expect(mem.objects.size).toBe(1)
  })

  it("is idempotent and a no-op for a version the workspace does not own", async () => {
    fetchPack.mockResolvedValue(files())
    const db = memoryDb(), mem = memoryStorage()
    const version = await installAndAttach(db, mem, "ws-1")
    await expect(removeWorkspaceCapabilityPack({ workspaceId: "ws-2", packVersionId: version.id }, db.prisma)).resolves.toEqual({ removed: 0 })
    expect(db.attachments).toHaveLength(1)
    await removeWorkspaceCapabilityPack({ workspaceId: "ws-1", packVersionId: version.id }, db.prisma)
    await expect(removeWorkspaceCapabilityPack({ workspaceId: "ws-1", packVersionId: version.id }, db.prisma)).resolves.toEqual({ removed: 0 })
  })

  it("never touches another workspace's attachment to the same source", async () => {
    fetchPack.mockResolvedValue(files())
    const db = memoryDb(), mem = memoryStorage()
    const first = await installAndAttach(db, mem, "ws-1")
    await installAndAttach(db, mem, "ws-2")
    await removeWorkspaceCapabilityPack({ workspaceId: "ws-1", packVersionId: first.id }, db.prisma)
    expect(db.attachments.map((a) => a.workspaceId)).toEqual(["ws-2"])
  })

  it("lets a removed pack be reinstalled onto the same version row with the same archive", async () => {
    fetchPack.mockResolvedValue(files())
    const db = memoryDb(), mem = memoryStorage()
    const first = await installAndAttach(db, mem, "ws-1")
    await removeWorkspaceCapabilityPack({ workspaceId: "ws-1", packVersionId: first.id }, db.prisma)
    const again = await installAndAttach(db, mem, "ws-1")
    expect(again.id).toBe(first.id)
    expect(db.versions).toHaveLength(1)
    expect(db.attachments).toEqual([expect.objectContaining({ workspaceId: "ws-1", capabilityPackVersionId: first.id, enabled: true })])
    expect(mem.objects.size).toBe(1)
  })

  it("removes a stale row whose archive is missing without reading storage", async () => {
    fetchPack.mockResolvedValue(files())
    const db = memoryDb(), mem = memoryStorage()
    const version = await installAndAttach(db, mem, "ws-1")
    // The row now points at an archive this environment does not hold (for example a pack source that was later renamed).
    mem.objects.clear()
    version.artifactPathname = "capability-packs/sha256/gone.json"
    version.artifactSha256 = "0".repeat(64)
    // Enabling a stale row fails, but removing it does not read storage.
    await expect(configureWorkspaceCapabilityPack({ workspaceId: "ws-1", packVersionId: version.id, enabledSkillIds: ["sample"], enabled: true }, db.prisma, mem.storage)).rejects.toThrow()
    await expect(removeWorkspaceCapabilityPack({ workspaceId: "ws-1", packVersionId: version.id }, db.prisma)).resolves.toEqual({ removed: 1 })
    expect(db.attachments).toHaveLength(0)
  })
})
