import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  resolveAcpHarnessAuth,
  sandboxAuthPathForHarness,
  seedAcpAuthIntoSandbox,
  syncRefreshedAcpAuthFromSandbox,
} from "@/lib/agent-acp-auth"

const tempDirs: string[] = []

function makeAuthDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "compass-acp-auth-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("resolveAcpHarnessAuth", () => {
  it("refuses antigravity when AGENT_SANDBOX_PROVIDER is not docker", async () => {
    const res = await resolveAcpHarnessAuth("antigravity", { AGENT_SANDBOX_PROVIDER: "vercel" })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe("PROVIDER_UNSUPPORTED")
  })

  it("returns AUTH_REQUIRED for antigravity on docker when token file is missing", async () => {
    const dir = makeAuthDir()
    const res = await resolveAcpHarnessAuth("antigravity", {
      AGENT_SANDBOX_PROVIDER: "docker",
      AGENT_HARNESS_AUTH_DIR: dir,
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe("AUTH_REQUIRED")
      expect(res.message).toContain("./bin/auth-harness.sh antigravity")
    }
  })

  it("seeds antigravity OAuth token on docker and rejects symlinks", async () => {
    const dir = makeAuthDir()
    const agyDir = path.join(dir, "antigravity")
    mkdirSync(agyDir, { recursive: true })
    const tokenPath = path.join(agyDir, "antigravity-oauth-token")
    writeFileSync(tokenPath, "dummy-oauth-payload", { mode: 0o600 })

    const res = await resolveAcpHarnessAuth("antigravity", {
      AGENT_SANDBOX_PROVIDER: "docker",
      AGENT_HARNESS_AUTH_DIR: dir,
    })
    expect(res.ok).toBe(true)
    if (res.ok && res.mode === "subscription") {
      expect(res.seedFile.path).toBe("/vercel/sandbox/.acp-home/.gemini/antigravity-cli/antigravity-oauth-token")
      expect(Buffer.from(res.seedFile.content).toString("utf8")).toBe("dummy-oauth-payload")
      expect(res.gatewayApiKey).toBeUndefined()
    }

    // Replace with symlink outside auth dir -> must be rejected.
    rmSync(tokenPath)
    symlinkSync("/etc/hostname", tokenPath)
    const symRes = await resolveAcpHarnessAuth("antigravity", {
      AGENT_SANDBOX_PROVIDER: "docker",
      AGENT_HARNESS_AUTH_DIR: dir,
    })
    expect(symRes.ok).toBe(false)
  })

  it("opencode-acp prefers subscription auth.json on docker and falls back to AI_GATEWAY_API_KEY", async () => {
    const dir = makeAuthDir()
    const ocDir = path.join(dir, "opencode-acp")
    mkdirSync(ocDir, { recursive: true })
    writeFileSync(path.join(ocDir, "auth.json"), '{"provider":"sub"}', { mode: 0o600 })

    const subRes = await resolveAcpHarnessAuth(
      "opencode-acp",
      { AGENT_SANDBOX_PROVIDER: "docker", AGENT_HARNESS_AUTH_DIR: dir, AI_GATEWAY_API_KEY: "vck_fallback" },
      async () => "vck_fallback",
    )
    expect(subRes.ok).toBe(true)
    if (subRes.ok) {
      expect(subRes.mode).toBe("subscription")
      expect(subRes.gatewayApiKey).toBeUndefined()
    }

    // Remove auth.json -> falls back to gateway key.
    rmSync(path.join(ocDir, "auth.json"))
    const gwRes = await resolveAcpHarnessAuth(
      "opencode-acp",
      { AGENT_SANDBOX_PROVIDER: "docker", AGENT_HARNESS_AUTH_DIR: dir },
      async () => "vck_fallback",
    )
    expect(gwRes.ok).toBe(true)
    if (gwRes.ok) {
      expect(gwRes.mode).toBe("gateway")
      expect(gwRes.gatewayApiKey).toBe("vck_fallback")
    }

    // Neither present -> AUTH_REQUIRED.
    const noneRes = await resolveAcpHarnessAuth(
      "opencode-acp",
      { AGENT_SANDBOX_PROVIDER: "docker", AGENT_HARNESS_AUTH_DIR: dir },
      async () => undefined,
    )
    expect(noneRes.ok).toBe(false)
    if (!noneRes.ok) expect(noneRes.code).toBe("AUTH_REQUIRED")
  })
})

describe("seedAcpAuthIntoSandbox & syncRefreshedAcpAuthFromSandbox", () => {
  it("writes seeded file and sets mode 0600 inside the sandbox", async () => {
    const dir = makeAuthDir()
    mkdirSync(path.join(dir, "antigravity"), { recursive: true })
    writeFileSync(path.join(dir, "antigravity", "antigravity-oauth-token"), "tok-v1", { mode: 0o600 })

    const resolved = await resolveAcpHarnessAuth("antigravity", {
      AGENT_SANDBOX_PROVIDER: "docker",
      AGENT_HARNESS_AUTH_DIR: dir,
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return

    const writeFiles = vi.fn(async () => {})
    const runCommand = vi.fn(async () => ({ exitCode: 0 }))
    await seedAcpAuthIntoSandbox({ writeFiles, runCommand: runCommand as never }, resolved)
    expect(writeFiles).toHaveBeenCalledTimes(1)
    expect(runCommand).toHaveBeenCalledWith({
      cmd: "chmod",
      args: ["600", sandboxAuthPathForHarness("antigravity")],
    })
  })

  it("atomically syncs back refreshed OAuth tokens only when SHA-256 changes on docker", async () => {
    const dir = makeAuthDir()
    const tokenPath = path.join(dir, "antigravity", "antigravity-oauth-token")
    mkdirSync(path.dirname(tokenPath), { recursive: true })
    writeFileSync(tokenPath, "tok-v1", { mode: 0o600 })

    const env = { AGENT_SANDBOX_PROVIDER: "docker", AGENT_HARNESS_AUTH_DIR: dir }
    const resolved = await resolveAcpHarnessAuth("antigravity", env)
    expect(resolved.ok).toBe(true)
    if (!resolved.ok || resolved.mode !== "subscription") return

    // Unchanged bytes -> no sync.
    const noChange = await syncRefreshedAcpAuthFromSandbox({
      sandbox: { readFileToBuffer: async () => Buffer.from("tok-v1") },
      harness: "antigravity",
      seedSha256: resolved.seedSha256,
      env,
    })
    expect(noChange.synced).toBe(false)

    // Refreshed bytes -> atomic update with 0600 mode.
    const refreshed = await syncRefreshedAcpAuthFromSandbox({
      sandbox: { readFileToBuffer: async () => Buffer.from("tok-v2-refreshed") },
      harness: "antigravity",
      seedSha256: resolved.seedSha256,
      env,
    })
    expect(refreshed.synced).toBe(true)
    expect(readFileSync(tokenPath, "utf8")).toBe("tok-v2-refreshed")
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600)

    // Non-docker provider -> never syncs.
    const vercelNoop = await syncRefreshedAcpAuthFromSandbox({
      sandbox: { readFileToBuffer: async () => Buffer.from("tok-v3") },
      harness: "antigravity",
      seedSha256: resolved.seedSha256,
      env: { AGENT_SANDBOX_PROVIDER: "vercel", AGENT_HARNESS_AUTH_DIR: dir },
    })
    expect(vercelNoop.synced).toBe(false)
    expect(readFileSync(tokenPath, "utf8")).toBe("tok-v2-refreshed")
  })
})
