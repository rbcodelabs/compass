import { describe, expect, it } from "vitest"
import { getSandboxProvider, sandboxAppOrigin, sandboxProviderId } from "@/lib/sandbox-provider-select"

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

describe("sandboxAppOrigin", () => {
  const request = "http://192.168.68.251:3180"
  it("is the request origin on vercel, even if the docker setting is present", () => {
    expect(sandboxAppOrigin(request, env({}))).toBe(request)
    expect(sandboxAppOrigin(request, env({ AGENT_SANDBOX_DOCKER_APP_URL: "http://host.containers.internal:3180" }))).toBe(request)
  })
  it("is the request origin under docker when no address is configured", () => {
    expect(sandboxAppOrigin(request, env({ AGENT_SANDBOX_PROVIDER: "docker" }))).toBe(request)
    expect(sandboxAppOrigin(request, env({ AGENT_SANDBOX_PROVIDER: "docker", AGENT_SANDBOX_DOCKER_APP_URL: "  " }))).toBe(request)
  })
  it("uses the configured origin under docker (path and trailing slash dropped)", () => {
    expect(sandboxAppOrigin(request, env({ AGENT_SANDBOX_PROVIDER: "docker", AGENT_SANDBOX_DOCKER_APP_URL: "http://host.containers.internal:3180/" }))).toBe("http://host.containers.internal:3180")
  })
  it("rejects a malformed or credentialed address instead of falling back", () => {
    for (const bad of ["not a url", "ftp://host", "http://user:pw@host:3180"]) {
      expect(() => sandboxAppOrigin(request, env({ AGENT_SANDBOX_PROVIDER: "docker", AGENT_SANDBOX_DOCKER_APP_URL: bad }))).toThrow(/AGENT_SANDBOX_DOCKER_APP_URL/)
    }
  })
})
