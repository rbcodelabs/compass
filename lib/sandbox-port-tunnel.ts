/**
 * Helpers for a provider that implements `SandboxHandle.exposePort`. Provider-neutral: no platform SDK, no I/O.
 *
 * A provider whose sandbox serves the tunnel next to its run channel implements `exposePort` as
 * `portTunnelTarget(await this.runChannel(), port)`. The rules checked here are the ones the tunnel contract (lib/preview-proxy.ts header)
 * relies on: the tunnel URL is derived from the run channel URL by swapping a trailing `/run` for `/tunnel`, so an endpoint that does
 * not end in `/run` cannot carry a tunnel.
 */

import type { PortTunnelTarget, RunChannelEndpoint, SandboxHandle } from "@/lib/sandbox-provider"

export class PortTunnelError extends Error {
  constructor(message: string, readonly reason: "bad_port" | "bad_endpoint") {
    super(message)
    this.name = "PortTunnelError"
  }
}

/** True when the handle can expose a port through the tunnel contract. The capability flag: callers check this instead of probing a provider id. */
export function supportsPortTunnel(handle: SandboxHandle): handle is SandboxHandle & Required<Pick<SandboxHandle, "exposePort">> {
  return typeof handle.exposePort === "function"
}

/** A TCP port number: an integer from 1 to 65535. The sandbox refuses the rest with close code 4400; failing here gives the caller a readable error first. */
export function assertTunnelablePort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PortTunnelError(`${String(port)} is not a valid TCP port`, "bad_port")
  }
}

const TUNNEL_SCHEMES = new Set(["ws:", "wss:", "http:", "https:"])

/** Validate a run channel endpoint and port and return the target the preview proxy takes. The headers are copied, never aliased. */
export function portTunnelTarget(endpoint: RunChannelEndpoint, port: number): PortTunnelTarget {
  assertTunnelablePort(port)
  let url: URL
  try {
    url = new URL(endpoint.url)
  } catch {
    throw new PortTunnelError("the sandbox run channel address is not a URL", "bad_endpoint")
  }
  if (!TUNNEL_SCHEMES.has(url.protocol)) {
    throw new PortTunnelError(`the sandbox run channel address uses ${url.protocol}, not a WebSocket or HTTP scheme`, "bad_endpoint")
  }
  if (!/\/run$/.test(url.pathname)) {
    throw new PortTunnelError("the sandbox run channel address does not end in /run, so no tunnel can be derived from it", "bad_endpoint")
  }
  return { endpoint: { url: endpoint.url, headers: { ...endpoint.headers } }, port }
}
