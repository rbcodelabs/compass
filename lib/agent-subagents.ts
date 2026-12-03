/**
 * Read-only subagent fan-out policy (agent swarms, Phase 1), default OFF behind AGENT_SUBAGENTS_ENABLED.
 *
 * The implementation lives in scripts/agent/agent-subagents.ts because the sandbox entry script imports it there (it is
 * shipped into the microVM next to turn-entry.ts and must stay dependency-free, strip-only TypeScript). Host code and tests
 * import it from here.
 */
export * from "../scripts/agent/agent-subagents.ts"
