/**
 * Runs once when a Node server instance starts. It only validates
 * configuration: on a non-Vercel production host without COMPASS_ENV the
 * process should refuse to start with a clear message, not fail later on the
 * first request that happens to need the environment.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return
  const { assertCompassEnvConfigured } = await import("./lib/runtime-env")
  assertCompassEnvConfigured()
  // COMPASS_LAN_SIGNIN=1 on a host that fails any safety gate (Vercel, preview, public URL, weak code) must be loud, not inert.
  const { assertLanSigninConfigured } = await import("./lib/lan-signin")
  assertLanSigninConfigured()
  // Experimental (AGENT_RUN_CHANNEL=1): also adopt runs whose event reader went away. A failure here must not stop startup.
  if (process.env.AGENT_RUN_CHANNEL === "1") {
    try {
      const { startRunChannelAdopter } = await import("./lib/agent-run-channel-runtime")
      startRunChannelAdopter()
    } catch (error) {
      console.error("[run-channel] adopter failed to start", error instanceof Error ? error.message : String(error))
    }
  }
}
