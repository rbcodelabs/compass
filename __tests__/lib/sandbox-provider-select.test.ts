import { describe, expect, it } from "vitest"
import { getSandboxProvider, sandboxProviderId } from "@/lib/sandbox-provider-select"

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv

describe("sandbox provider selection", () => {
  it("defaults to vercel when AGENT_SANDBOX_PROVIDER is unset or blank", () => {
    expect(sandboxProviderId(env({}))).toBe("vercel")
    expect(sandboxProviderId(env({ AGENT_SANDBOX_PROVIDER: "  " }))).toBe("vercel")
    expect(getSandboxProvider(env({})).id).toBe("vercel")
  })

  it("accepts vercel case-insensitively", () => {
    expect(sandboxProviderId(env({ AGENT_SANDBOX_PROVIDER: " Vercel " }))).toBe("vercel")
  })

  it("selects the docker provider case-insensitively, per call", () => {
    expect(sandboxProviderId(env({ AGENT_SANDBOX_PROVIDER: " Docker " }))).toBe("docker")
    expect(getSandboxProvider(env({ AGENT_SANDBOX_PROVIDER: "docker" })).id).toBe("docker")
    expect(getSandboxProvider(env({})).id).toBe("vercel")
  })

  it("rejects an unknown value instead of falling back", () => {
    expect(() => sandboxProviderId(env({ AGENT_SANDBOX_PROVIDER: "microvm" }))).toThrow(/Unknown AGENT_SANDBOX_PROVIDER/)
    expect(() => getSandboxProvider(env({ AGENT_SANDBOX_PROVIDER: "nope" }))).toThrow(/expected "vercel" or "docker"/)
  })
})
