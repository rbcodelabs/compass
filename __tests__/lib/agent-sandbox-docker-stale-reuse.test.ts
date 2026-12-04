import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SandboxHandle, SandboxProvider } from "@/lib/sandbox-provider"

const mockState = vi.hoisted(() => ({
  providerId: "docker" as "docker" | "vercel",
  provider: {
    id: "docker",
    boot: vi.fn(),
    getByName: vi.fn(),
    stopByName: vi.fn(),
    deleteImage: vi.fn(),
    isNotFound: vi.fn(() => false),
    isSnapshotGone: vi.fn(() => false),
  },
}))

vi.mock("@/lib/sandbox-provider-select", () => ({
  getSandboxProvider: () => mockState.provider as unknown as SandboxProvider,
  sandboxProviderId: () => mockState.providerId,
}))

import { acquireConversationSandbox } from "@/lib/agent-sandbox"

const NAME = "compass-agent-conv-dev-c-1"
const OLD_SNAP = "compass-agent-golden:1796308981587"
const NEW_SNAP = "compass-agent-golden:1796398167370"
const PROFILE = "restricted-abc123456789"
const POLICY = { allow: ["compass.test"], denySubnets: ["10.0.0.0/8"] }

function makeHandle(over: Partial<SandboxHandle> = {}): SandboxHandle {
  return {
    name: NAME,
    status: "stopped",
    tags: { snapshotId: OLD_SNAP, profile: PROFILE },
    expiresAt: new Date(Date.now() + 60 * 60_000),
    runCommand: vi.fn().mockResolvedValue({ exitCode: 0 }),
    getCommand: vi.fn().mockResolvedValue(null),
    writeFiles: vi.fn().mockResolvedValue(undefined),
    readFileToBuffer: vi.fn().mockResolvedValue(null),
    extendTimeout: vi.fn().mockResolvedValue(undefined),
    updateNetworkPolicy: vi.fn().mockResolvedValue(undefined),
    snapshot: vi.fn().mockResolvedValue({ imageId: NEW_SNAP, sizeBytes: 0 }),
    stop: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    ...over,
  }
}

const opts = (snapshotId = NEW_SNAP) => ({
  name: NAME,
  snapshotId,
  profile: PROFILE,
  previous: { status: "INTERRUPTED", finishedAt: new Date(), sandboxName: NAME },
  requiredMs: 10 * 60_000,
  boot: {
    timeoutMs: 20 * 60_000,
    tags: { runId: "r-2", workspaceId: "ws-1", snapshotId, profile: PROFILE },
    networkPolicy: POLICY,
  },
})

describe("acquireConversationSandbox (docker stale stopped container recreation)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockState.providerId = "docker"
    vi.spyOn(console, "warn").mockImplementation(() => {})
  })

  it("deletes and recreates a stopped docker container whose snapshotId differs from the resolved snapshot", async () => {
    const staleStopped = makeHandle({ status: "stopped", tags: { snapshotId: OLD_SNAP, profile: PROFILE } })
    const freshBooted = makeHandle({ status: "running", tags: { snapshotId: NEW_SNAP, profile: PROFILE } })
    mockState.provider.getByName.mockResolvedValueOnce(staleStopped)
    mockState.provider.boot.mockResolvedValueOnce(freshBooted)

    const result = await acquireConversationSandbox(opts(NEW_SNAP))

    expect(result).toEqual({ sandbox: freshBooted, reused: false, reason: "snapshot-mismatch" })
    expect(staleStopped.delete).toHaveBeenCalledTimes(1)
    expect(mockState.provider.getByName).toHaveBeenCalledTimes(1)
    expect(mockState.provider.boot).toHaveBeenCalledWith(expect.objectContaining({ snapshotId: NEW_SNAP, name: NAME, persistent: true }))
  })

  it("still resumes a stopped docker container when its snapshotId matches the resolved snapshot", async () => {
    const matchingStopped = makeHandle({ status: "stopped", tags: { snapshotId: NEW_SNAP, profile: PROFILE } })
    const resumedRunning = makeHandle({ status: "running", tags: { snapshotId: NEW_SNAP, profile: PROFILE } })
    mockState.provider.getByName.mockResolvedValueOnce(matchingStopped).mockResolvedValueOnce(resumedRunning)

    const result = await acquireConversationSandbox(opts(NEW_SNAP))

    expect(result).toEqual({ sandbox: resumedRunning, reused: true, reason: "resumed" })
    expect(matchingStopped.delete).not.toHaveBeenCalled()
    expect(mockState.provider.boot).not.toHaveBeenCalled()
  })

  it("does not discard a stopped vercel sandbox on snapshot mismatch", async () => {
    mockState.providerId = "vercel"
    const stoppedVercel = makeHandle({ status: "stopped", tags: { snapshotId: OLD_SNAP, profile: PROFILE } })
    const resumedVercel = makeHandle({ status: "running", tags: { snapshotId: OLD_SNAP, profile: PROFILE } })
    mockState.provider.getByName.mockResolvedValueOnce(stoppedVercel).mockResolvedValueOnce(resumedVercel)

    const result = await acquireConversationSandbox(opts(NEW_SNAP))

    expect(result).toEqual({ sandbox: resumedVercel, reused: true, reason: "resumed" })
    expect(stoppedVercel.delete).not.toHaveBeenCalled()
    expect(mockState.provider.boot).not.toHaveBeenCalled()
  })
})
