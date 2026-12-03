#!/usr/bin/env node
/**
 * The single owner of the Node heap for Compass's heavy gates (typecheck, lint, build, build:e2e, unit tests).
 *
 *   node scripts/run-gate.mjs <command> [args...]      e.g. node scripts/run-gate.mjs tsc --noEmit
 *
 * Why a wrapper instead of NODE_OPTIONS in each CI/tq config: tq injects its own NODE_OPTIONS (default
 * --max-old-space-size=4096, profiles may repeat it per step) and GitHub CI sets whatever its workflow says, so a heap set
 * only in one runner config leaves the others on a smaller heap (PR #645: green on GitHub at 6144, OOM in tq at 4096). Every
 * package.json gate script goes through here, so every runner and local run gets the same value regardless of what it
 * exports. Change GATE_HEAP_MB below and nowhere else.
 *
 * Exit behaviour: the gate's exit code is propagated unchanged; death by signal exits 128+signal; a V8 out-of-memory abort
 * (SIGABRT / 134) is therefore non-zero like any other failure. The wrapper never swallows a status, and a failure to
 * spawn exits 127.
 */
import { spawn } from "node:child_process"
import os from "node:os"
import { pathToFileURL } from "node:url"

/** Old-space heap, in MiB, for every heavy Compass gate. The only place this number is written. */
export const GATE_HEAP_MB = 6144

const HEAP_FLAG = /(^|\s)--max[-_]old[-_]space[-_]size(=\S*|\s+\S+)?/g

/**
 * Returns `existing` with any max-old-space-size flag replaced by the canonical gate heap; other flags are preserved.
 * @param {string | undefined} existing
 */
export function gateNodeOptions(existing) {
  const others = (existing ?? "").replace(HEAP_FLAG, " ").trim()
  return `${others ? `${others} ` : ""}--max-old-space-size=${GATE_HEAP_MB}`
}

/**
 * Maps a child's termination to the exit code the wrapper must use. Anything that is not a clean 0 is non-zero.
 * @param {number | null} code
 * @param {NodeJS.Signals | null} signal
 */
export function exitCodeFor(code, signal) {
  if (signal) return 128 + (os.constants.signals[signal] ?? 1)
  return code ?? 1
}

/**
 * @param {string[]} argv command and arguments
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>}
 */
export function runGate(argv, env = process.env) {
  const [command, ...args] = argv
  if (!command) {
    process.stderr.write("usage: node scripts/run-gate.mjs <command> [args...]\n")
    return Promise.resolve(2)
  }
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", env: { ...env, NODE_OPTIONS: gateNodeOptions(env.NODE_OPTIONS) } })
    const forward = (signal) => () => child.kill(signal)
    for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, forward(signal))
    child.on("error", (error) => {
      process.stderr.write(`run-gate: cannot run "${command}": ${error.message}\n`)
      resolve(127)
    })
    child.on("close", (code, signal) => resolve(exitCodeFor(code, signal)))
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await runGate(process.argv.slice(2))
}
