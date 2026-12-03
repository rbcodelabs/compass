import { describe, expect, it } from "vitest"
import {
  DOCKER_CONTAINER_RETENTION_MS,
  dockerContainerRetentionMs,
  reapStoppedConversationContainers,
  type CliResult,
  type ContainerCli,
} from "@/lib/sandbox-provider-docker"
import { reapStoppedSandboxContainers } from "@/lib/sandbox-provider-select"

const NOW = new Date("2026-12-03T12:00:00Z")
const DAY = 24 * 60 * 60_000
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString()
const ok = (stdout = ""): CliResult => ({ code: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) })
const fail = (code: number, stderr = ""): CliResult => ({ code, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr) })

type Box = { id: string; name: string; status: string; finishedAt?: string; labels: Record<string, string> }
const conv = (id: string, status: string, finishedDaysAgo: number | null, extra: Partial<Box> = {}): Box => ({
  id,
  name: `compass-agent-conv-${id}`,
  status,
  finishedAt: finishedDaysAgo === null ? undefined : ago(finishedDaysAgo),
  labels: { "compass.sandbox": "1", "compass.sandbox-name": `compass-agent-conv-${id}` },
  ...extra,
})

/** A fake runtime holding `boxes`. Records every call; `rm` without -f refuses a running box like the real CLI. */
function runtime(boxes: Box[]) {
  const calls: string[][] = []
  const removed: string[] = []
  const cli: ContainerCli = async (args) => {
    calls.push(args)
    if (args[0] === "ps") {
      // The label filter is applied by the runtime: only boxes carrying compass.sandbox=1 come back.
      const wanted = args[args.indexOf("--filter") + 1]
      const [key, value] = wanted.replace(/^label=/, "").split("=")
      return ok(boxes.filter((b) => b.labels[key] === value).map((b) => b.id).join("\n"))
    }
    if (args[0] === "inspect") {
      const box = boxes.find((b) => b.id === args[args.length - 1])
      if (!box) return fail(1, "Error: No such object")
      return ok(JSON.stringify({ Name: `/${box.name}`, State: { Status: box.status, FinishedAt: box.finishedAt ?? "0001-01-01T00:00:00Z" }, Config: { Labels: box.labels } }))
    }
    if (args[0] === "rm") {
      expect(args).not.toContain("-f")
      const box = boxes.find((b) => b.name === args[args.length - 1])
      if (!box) return fail(1, "Error: No such container")
      if (box.status === "running") return fail(1, "cannot remove a running container")
      removed.push(box.name)
      return ok()
    }
    return fail(1, "unexpected")
  }
  return { cli, calls, removed }
}

const reap = (boxes: Box[], extra: Parameters<typeof reapStoppedConversationContainers>[0] = {}) => {
  const rt = runtime(boxes)
  return reapStoppedConversationContainers({ cli: rt.cli, env: {}, now: NOW, log: () => {}, ...extra }).then((result) => ({ result, ...rt }))
}

describe("docker container reaper", () => {
  it("removes only stopped conversation containers past retention, with rm -v and no force", async () => {
    const { result, removed, calls } = await reap([conv("old", "exited", 8), conv("fresh", "exited", 2)])
    expect(removed).toEqual(["compass-agent-conv-old"])
    expect(result.removed).toEqual([{ container: "compass-agent-conv-old", sandboxName: "compass-agent-conv-old", stoppedAt: ago(8) }])
    expect(calls.find((c) => c[0] === "rm")).toEqual(["rm", "-v", "compass-agent-conv-old"])
    expect(result.examined).toBe(2)
  })

  it("never removes running, paused, created or restarting containers, however old", async () => {
    const boxes = ["running", "paused", "created", "restarting"].map((s) => conv(s, s, 30))
    const { removed, result } = await reap(boxes)
    expect(removed).toEqual([])
    expect(result.failed).toEqual([])
  })

  it("NEGATIVE: never touches unrelated containers, lookalikes or other Compass containers", async () => {
    const boxes: Box[] = [
      // No compass label at all: a user's own container, even one that happens to share the name prefix.
      { id: "db", name: "postgres", status: "exited", finishedAt: ago(90), labels: {} },
      { id: "lookalike", name: "compass-agent-conv-lookalike", status: "exited", finishedAt: ago(90), labels: {} },
      { id: "other-label", name: "compass-agent-conv-x", status: "exited", finishedAt: ago(90), labels: { "compass.sandbox": "0", "compass.sandbox-name": "compass-agent-conv-x" } },
      // Ours, but not a conversation sandbox (per-run containers remove themselves).
      { id: "run", name: "compass-agent-run-1", status: "exited", finishedAt: ago(90), labels: { "compass.sandbox": "1", "compass.sandbox-name": "compass-agent-run-1" } },
      // Labelled as a conversation sandbox but the real container name does not match what this provider would have created.
      { id: "renamed", name: "someone-elses-box", status: "exited", finishedAt: ago(90), labels: { "compass.sandbox": "1", "compass.sandbox-name": "compass-agent-conv-renamed" } },
      // Prefix only appears mid-name.
      { id: "mid", name: "x-compass-agent-conv-y", status: "exited", finishedAt: ago(90), labels: { "compass.sandbox": "1", "compass.sandbox-name": "x-compass-agent-conv-y" } },
    ]
    const { removed, calls, result } = await reap(boxes)
    expect(removed).toEqual([])
    expect(calls.some((c) => c[0] === "rm")).toBe(false)
    expect(result.removed).toEqual([])
  })

  it("keeps a container whose stop time is unknown", async () => {
    const { removed } = await reap([conv("never", "exited", null), conv("junk", "exited", 9, { finishedAt: "not-a-date" })])
    expect(removed).toEqual([])
  })

  it("is idempotent: a second pass finds nothing left, and a box that vanishes mid-pass is not an error", async () => {
    const boxes = [conv("old", "exited", 10)]
    const first = runtime(boxes)
    await reapStoppedConversationContainers({ cli: first.cli, env: {}, now: NOW, log: () => {} })
    boxes.splice(0, boxes.length)
    const again = await reapStoppedConversationContainers({ cli: first.cli, env: {}, now: NOW, log: () => {} })
    expect(again).toEqual({ examined: 0, removed: [], failed: [] })

    const gone: ContainerCli = async (args) => (args[0] === "ps" ? ok("ghost\n") : fail(1, "Error: No such object"))
    expect(await reapStoppedConversationContainers({ cli: gone, env: {}, now: NOW, log: () => {} })).toEqual({ examined: 0, removed: [], failed: [] })
  })

  it("reports a failed removal and carries on with the rest", async () => {
    const boxes = [conv("a", "exited", 9), conv("b", "exited", 9)]
    const rt = runtime(boxes)
    const cli: ContainerCli = async (args) => (args[0] === "rm" && args[2].endsWith("-a") ? fail(1, "device busy") : rt.cli(args))
    const result = await reapStoppedConversationContainers({ cli, env: {}, now: NOW, log: () => {} })
    expect(result.removed.map((r) => r.container)).toEqual(["compass-agent-conv-b"])
    expect(result.failed).toEqual([{ container: "compass-agent-conv-a", error: expect.stringContaining("device busy") }])
  })

  it("logs what it removed, and stays quiet when there is nothing to do", async () => {
    const messages: unknown[][] = []
    const log = (m: string, d: unknown) => messages.push([m, d])
    await reap([conv("old", "exited", 8)], { log })
    expect(messages).toHaveLength(1)
    expect(JSON.stringify(messages[0])).toContain("compass-agent-conv-old")
    messages.length = 0
    await reap([conv("fresh", "exited", 1)], { log })
    expect(messages).toEqual([])
  })

  it("honours the removal limit per pass", async () => {
    const { removed } = await reap([conv("a", "exited", 9), conv("b", "exited", 9), conv("c", "exited", 9)], { limit: 2 })
    expect(removed).toHaveLength(2)
  })

  it("surfaces a failing listing instead of pretending nothing was due", async () => {
    await expect(reapStoppedConversationContainers({ cli: async () => fail(125, "cannot connect to runtime"), env: {}, now: NOW })).rejects.toThrow(/list sandbox containers failed/)
  })
})

describe("docker container reaper: retention setting", () => {
  it("defaults to 7 days and accepts a positive number of days; bad values fall back", () => {
    expect(DOCKER_CONTAINER_RETENTION_MS).toBe(7 * DAY)
    expect(dockerContainerRetentionMs({})).toBe(7 * DAY)
    expect(dockerContainerRetentionMs({ AGENT_SANDBOX_DOCKER_RETENTION_DAYS: "2" } as NodeJS.ProcessEnv)).toBe(2 * DAY)
    for (const bad of ["", "0", "-3", "abc", "NaN"]) expect(dockerContainerRetentionMs({ AGENT_SANDBOX_DOCKER_RETENTION_DAYS: bad } as NodeJS.ProcessEnv)).toBe(7 * DAY)
  })

  it("uses the configured age", async () => {
    const { removed } = await reap([conv("three", "exited", 3)], { retentionMs: undefined, env: { AGENT_SANDBOX_DOCKER_RETENTION_DAYS: "2" } as NodeJS.ProcessEnv })
    expect(removed).toEqual(["compass-agent-conv-three"])
  })
})

describe("reapStoppedSandboxContainers (provider gate)", () => {
  it("is inert for the Vercel provider: returns null and starts no CLI", async () => {
    expect(await reapStoppedSandboxContainers({} as NodeJS.ProcessEnv)).toBeNull()
    expect(await reapStoppedSandboxContainers({ AGENT_SANDBOX_PROVIDER: "vercel" } as NodeJS.ProcessEnv)).toBeNull()
  })

  it("never throws for docker: a missing runtime is reported as an error value", async () => {
    const out = await reapStoppedSandboxContainers({ AGENT_SANDBOX_PROVIDER: "docker", AGENT_SANDBOX_DOCKER_BIN: "/nonexistent/compass-no-such-cli" } as NodeJS.ProcessEnv)
    expect(out).toEqual({ error: expect.any(String) })
  })
})
