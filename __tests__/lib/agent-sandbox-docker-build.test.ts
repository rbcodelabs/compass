import { afterEach, describe, expect, it, vi } from "vitest"

const vercelCreate = vi.hoisted(() => vi.fn(async () => {
  throw new Error("Vercel Sandbox must not be used when AGENT_SANDBOX_PROVIDER=docker")
}))
vi.mock("@vercel/sandbox", () => ({ Sandbox: { create: vercelCreate, get: vercelCreate }, Snapshot: { get: vercelCreate }, APIError: class extends Error {} }))

type Step = { cmd: string; args: string[]; sudo?: boolean }
const state = vi.hoisted(() => ({ steps: [] as Array<{ cmd: string; args: string[]; sudo?: boolean }>, boots: [] as Array<{ snapshotId: string; name?: string }>, writes: [] as string[], snapshots: 0, stops: 0 }))

function fakeHandle() {
  return {
    name: "fake",
    status: "running",
    tags: undefined,
    expiresAt: undefined,
    async runCommand(params: Step & { detached?: boolean }) {
      state.steps.push({ cmd: params.cmd, args: params.args ?? [], sudo: params.sudo })
      const output = /smoke/.test(params.args?.join(" ") ?? "") || params.args?.[0]?.includes("smoke") ? "chromium ok version=130.0.1\nopencode ok\n" : ""
      return {
        cmdId: "c",
        exitCode: 0,
        logs: () => (async function* () { if (output) yield { stream: "stdout" as const, data: output } })(),
        wait: async () => ({ exitCode: 0 }),
      }
    },
    getCommand: async () => null,
    writeFiles: async (files: Array<{ path: string }>) => void state.writes.push(...files.map((file) => file.path)),
    readFileToBuffer: async () => null,
    extendTimeout: async () => {},
    updateNetworkPolicy: async () => {},
    snapshot: async () => ((state.snapshots += 1), { imageId: "compass-agent-golden:42", sizeBytes: 1000 }),
    stop: async () => void (state.stops += 1),
    delete: async () => {},
  }
}

vi.mock("@/lib/sandbox-provider-select", () => ({
  sandboxProviderId: () => (process.env.AGENT_SANDBOX_PROVIDER === "docker" ? "docker" : "vercel"),
  getSandboxProvider: () => ({
    id: "docker",
    boot: async (options: { snapshotId: string; name?: string }) => (state.boots.push({ snapshotId: options.snapshotId, name: options.name }), fakeHandle()),
    getByName: async () => fakeHandle(),
    stopByName: async () => {},
    deleteImage: async () => {},
    isNotFound: () => false,
    isSnapshotGone: () => false,
  }),
}))

import { buildGoldenSnapshot, computeDepsFingerprint } from "@/lib/agent-sandbox"

afterEach(() => {
  vi.unstubAllEnvs()
  state.steps.length = 0
  state.boots.length = 0
  state.writes.length = 0
  state.snapshots = 0
  state.stops = 0
})

describe("golden image build on the docker provider", () => {
  it("boots the base image through the provider, installs Playwright's system deps instead of dnf, and commits an image", async () => {
    vi.stubEnv("AGENT_SANDBOX_PROVIDER", "docker")
    vi.stubEnv("AGENT_SANDBOX_DOCKER_BASE_IMAGE", "my-base:1")
    const result = await buildGoldenSnapshot()
    expect(vercelCreate).not.toHaveBeenCalled()
    expect(state.boots[0]).toMatchObject({ snapshotId: "my-base:1" })
    const commands = state.steps.map((step) => step.cmd)
    expect(commands).not.toContain("dnf")
    const deps = state.steps.find((step) => step.args.includes("install-deps"))
    expect(deps).toEqual({ cmd: "npx", args: ["--no-install", "playwright-core", "install-deps", "chromium"], sudo: true })
    expect(state.steps.findIndex((step) => step.cmd === "npm")).toBeLessThan(state.steps.indexOf(deps!))
    const trim = state.steps.find((step) => step.cmd === "sh" && step.args[1]?.includes("apt-get clean"))
    expect(trim).toMatchObject({ sudo: true })
    expect(state.steps.indexOf(trim!)).toBeGreaterThan(state.steps.indexOf(deps!))
    expect(state.writes).toContain("package.json")
    expect(state.snapshots).toBe(1)
    // The verify step boots the new image, not the base.
    expect(state.boots.map((boot) => boot.snapshotId)).toEqual(["my-base:1", "compass-agent-golden:42"])
    expect(result).toMatchObject({ snapshotId: "compass-agent-golden:42", browserVersion: "130.0.1", sizeBytes: 1000 })
    expect(result.depsFingerprint).toBe(computeDepsFingerprint())
  })

  it("changes the recipe fingerprint under docker, and leaves the Vercel fingerprint alone", () => {
    const vercel = computeDepsFingerprint()
    vi.stubEnv("AGENT_SANDBOX_PROVIDER", "docker")
    const docker = computeDepsFingerprint()
    vi.stubEnv("AGENT_SANDBOX_DOCKER_BASE_IMAGE", "other:2")
    const otherBase = computeDepsFingerprint()
    expect(new Set([vercel, docker, otherBase]).size).toBe(3)
    vi.stubEnv("AGENT_SANDBOX_PROVIDER", "vercel")
    expect(computeDepsFingerprint()).toBe(vercel)
  })
})
