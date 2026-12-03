import { describe, expect, it } from "vitest"
import { PortTunnelError, assertTunnelablePort, portTunnelTarget, supportsPortTunnel } from "@/lib/sandbox-port-tunnel"
import { createDockerSandboxProvider, type ContainerCli } from "@/lib/sandbox-provider-docker"
import { wrapVercelSandbox } from "@/lib/sandbox-provider-vercel"
import type { PortTunnelTarget, RunChannelEndpoint, SandboxHandle } from "@/lib/sandbox-provider"

const endpoint = (url = "wss://sbx.example.test/abc/run", headers: Record<string, string> = { authorization: "Bearer t" }): RunChannelEndpoint => ({ url, headers })

describe("assertTunnelablePort", () => {
  it.each([1, 80, 3000, 65535])("accepts %i", (port) => {
    expect(() => assertTunnelablePort(port)).not.toThrow()
  })
  it.each([0, -1, 65536, 3000.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects %s", (port) => {
    expect(() => assertTunnelablePort(port)).toThrow(PortTunnelError)
    try {
      assertTunnelablePort(port)
    } catch (error) {
      expect((error as PortTunnelError).reason).toBe("bad_port")
    }
  })
})

describe("portTunnelTarget", () => {
  it("returns the endpoint and port the preview proxy takes", () => {
    expect(portTunnelTarget(endpoint(), 3000)).toEqual({ endpoint: endpoint(), port: 3000 })
  })

  it("keeps a path prefix before /run and the query-free url as given", () => {
    expect(portTunnelTarget(endpoint("ws://10.0.0.5:9000/v1/sandboxes/x/run"), 5173).endpoint.url).toBe("ws://10.0.0.5:9000/v1/sandboxes/x/run")
  })

  it("copies the headers so a later change to the run channel value cannot alter the target", () => {
    const source = endpoint()
    const target = portTunnelTarget(source, 3000)
    source.headers.authorization = "changed"
    expect(target.endpoint.headers.authorization).toBe("Bearer t")
  })

  it("rejects a bad port before looking at the endpoint", () => {
    expect(() => portTunnelTarget(endpoint("not a url"), 0)).toThrow(expect.objectContaining({ reason: "bad_port" }))
  })

  it("rejects an address that is not a URL", () => {
    expect(() => portTunnelTarget(endpoint("not a url"), 3000)).toThrow(expect.objectContaining({ reason: "bad_endpoint" }))
  })

  it("rejects a scheme the tunnel cannot open", () => {
    expect(() => portTunnelTarget(endpoint("ftp://sbx.example.test/run"), 3000)).toThrow(expect.objectContaining({ reason: "bad_endpoint" }))
  })

  it("rejects an address that does not end in /run, since the tunnel is derived by swapping that suffix", () => {
    expect(() => portTunnelTarget(endpoint("wss://sbx.example.test/abc/runner"), 3000)).toThrow(expect.objectContaining({ reason: "bad_endpoint" }))
    expect(() => portTunnelTarget(endpoint("wss://sbx.example.test/abc/run/"), 3000)).toThrow(expect.objectContaining({ reason: "bad_endpoint" }))
    expect(() => portTunnelTarget(endpoint("wss://sbx.example.test/"), 3000)).toThrow(expect.objectContaining({ reason: "bad_endpoint" }))
  })

  it("ignores a query string when checking the suffix", () => {
    expect(() => portTunnelTarget(endpoint("wss://sbx.example.test/abc/run?x=1"), 3000)).not.toThrow()
  })
})

describe("supportsPortTunnel and a provider that implements exposePort", () => {
  /** What a provider with a run server in its sandbox writes: the tunnel rides on the run channel. */
  const handleWithTunnel = (): SandboxHandle => {
    const runChannel = async () => endpoint()
    const exposePort = async (port: number): Promise<PortTunnelTarget> => portTunnelTarget(await runChannel(), port)
    return { name: "box", runChannel, exposePort } as unknown as SandboxHandle
  }

  it("is true only when the handle has exposePort, and the target comes out through the contract", async () => {
    const handle = handleWithTunnel()
    expect(supportsPortTunnel(handle)).toBe(true)
    if (!supportsPortTunnel(handle)) throw new Error("unreachable")
    await expect(handle.exposePort(3000)).resolves.toEqual({ endpoint: endpoint(), port: 3000 })
    await expect(handle.exposePort(70000)).rejects.toBeInstanceOf(PortTunnelError)
  })

  it("is false for a handle with only a run channel, or nothing", () => {
    expect(supportsPortTunnel({ name: "box", runChannel: async () => endpoint() } as unknown as SandboxHandle)).toBe(false)
    expect(supportsPortTunnel({ name: "box" } as unknown as SandboxHandle)).toBe(false)
  })
})

describe("providers in this tree", () => {
  it("the vercel provider leaves exposePort out (its sandboxes cannot host a tunnel server)", () => {
    const handle = wrapVercelSandbox({ name: "box", status: "running" } as never)
    expect(supportsPortTunnel(handle)).toBe(false)
    expect(handle.exposePort).toBeUndefined()
  })

  it("the docker provider leaves exposePort out (it has no run channel to carry a tunnel)", async () => {
    const cli: ContainerCli = async (args) => ({
      code: 0,
      stdout: Buffer.from(args[0] === "inspect" ? JSON.stringify({ Name: "/box", State: { Status: "running" }, Config: { Labels: {} } }) : ""),
      stderr: Buffer.alloc(0),
    })
    const handle = await createDockerSandboxProvider({ cli, env: {} as NodeJS.ProcessEnv }).getByName("box")
    expect(supportsPortTunnel(handle)).toBe(false)
    expect(handle.exposePort).toBeUndefined()
    expect(handle.runChannel).toBeUndefined()
  })
})
