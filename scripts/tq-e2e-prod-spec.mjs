#!/usr/bin/env node
/**
 * Generates the `tq submit --profile custom --spec FILE` spec that runs the Compass functional e2e suite against the
 * production build with mock auth (E2E_SERVER=prod, see playwright.config.ts and lib/e2e-harness.ts).
 *
 *   # Routine 2-shard full-suite run across test-worker-1 and test-worker-2:
 *   node scripts/tq-e2e-prod-spec.mjs --shards 2 --out-prefix <dir>/e2e
 *
 *   # Single spec or targeted run:
 *   node scripts/tq-e2e-prod-spec.mjs [--spec e2e/functional/specs/a.spec.ts ...] [--shard k/N] [--unflagged-assert] [--control] [--out spec.json]
 *   tq submit --repo rbcodelabs/compass --sha <pushed 40-hex> --profile custom --spec spec.json --timeout 45m --json
 *
 * Steps: install, playwright-browsers, create-e2e-db, [build-unflagged-assert], build, assert, e2e.
 *   --shards <N> --out-prefix <p>  writes <p>-1-of-<N>.json .. <p>-<N>-of-<N>.json and prints each path on stdout.
 *   --shard <k/N>       runs Playwright with --shard=k/N in a single generated spec.
 *   --unflagged-assert  first builds WITHOUT the flag with `pnpm build` (which runs scripts/assert-no-mock-auth.mjs and fails on a
 *                       leak), then discards it. Off by default so routine runs skip the duplicate build; pass this only when changing
 *                       mock-auth gating or next.config.ts.
 *   --control           e2e on the dev server (E2E_SERVER=dev) instead of the default prod build (same SHA, same worker: the comparison control).
 * Never edit tq workers, and never run this from the Mac: the steps are heavy.
 */
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const ENV = {
  NEXT_TELEMETRY_DISABLED: "1",
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  PLAYWRIGHT_BROWSERS_PATH: "/var/lib/testq/home/.cache/ms-playwright",
  PLAYWRIGHT_SKIP_BROWSER_GC: "1",
  AUTH_SECRET: "testq-throwaway-e2e-auth-secret-not-a-secret",
}

/**
 * tq runs every step as `bash -c "<run>"` with no `-e`, so a multi-line step reports only its LAST command's status: a failing
 * `pnpm build` followed by `rm -rf .next` is a passing step. Every multi-line step therefore starts with this.
 * Heap sizing is deliberately absent here: pnpm scripts own it (scripts/run-gate.mjs), whatever NODE_OPTIONS tq injects.
 */
export const STRICT = "set -euo pipefail"
/** @param {string} body */
const strict = (body) => `${STRICT}\n${body}`

const COUNT_FAKES = `for s in 'compass-e2e-mock-auth-v1' 'e2e-no-provider' 'Test analysis: participant described' 'x-e2e-pm-fail-receipt-finalization'; do
  echo "$s: non-map files=$(find .next/server .next/static -type f ! -name '*.map' -print0 | xargs -0 grep -l -- "$s" | wc -l)"
done`

/**
 * @param {string} shard
 */
function validateShard(shard) {
  if (typeof shard !== "string" || !/^[1-9]\d*\/[1-9]\d*$/.test(shard)) {
    throw new Error(`Invalid shard "${shard}": expected k/N with positive integers (e.g. "1/2")`)
  }
  const [index, total] = shard.split("/").map(Number)
  if (index > total) {
    throw new Error(`Invalid shard "${shard}": shard index ${index} exceeds total ${total}`)
  }
}

/**
 * @param {{ specs?: string[], unflaggedAssert?: boolean, control?: boolean, e2eEnv?: string, shard?: string }} [options]
 * @returns {{ reserve_mb: number, timeout_s: number, database: boolean, node: string, env: Record<string, string>, steps: { name: string, run: string }[], artifacts: string[] }}
 */
export function buildTqSpec({ specs = [], unflaggedAssert = false, control = false, e2eEnv = "", shard } = {}) {
  if (shard !== undefined) validateShard(shard)
  const playwrightArgs = [...(shard ? [`--shard=${shard}`] : []), ...specs]
  const specArgs = playwrightArgs.length > 0 ? ` -- ${playwrightArgs.join(" ")}` : ""
  const e2eServer = control ? "E2E_SERVER=dev " : "E2E_SERVER=prod "
  const steps = [
    { name: "install", run: "corepack pnpm install --frozen-lockfile" },
    { name: "playwright-browsers", run: "corepack pnpm exec playwright install chromium" },
    { name: "create-e2e-db", run: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'create database compass_e2e'` },
  ]
  if (!control) {
    if (unflaggedAssert) {
      steps.push({
        name: "build-unflagged-assert",
        // The default build command, exactly as Vercel runs it: it ends with scripts/assert-no-mock-auth.mjs and fails on a leak.
        run: strict(`export CI=1\ncorepack pnpm build\necho UNFLAGGED artifact:\n${COUNT_FAKES}\nrm -rf .next`),
      })
    }
    steps.push(
      { name: "build", run: strict("export CI=1\n/usr/bin/time -v corepack pnpm build:e2e") },
      {
        name: "assert",
        // The flagged artifact must contain the marker; otherwise the unflagged assert above would prove nothing.
        run: strict(`test -f .next/BUILD_ID
n=$(find .next/server .next/static -type f ! -name '*.map' -print0 | xargs -0 grep -l 'compass-e2e-mock-auth-v1' | wc -l) || true
echo "flagged artifact: marker in $n deployable files"
${COUNT_FAKES}
test "$n" -gt 0`),
      },
    )
  }
  steps.push({
    name: "e2e",
    run: strict(`export DATABASE_URL="\${DATABASE_URL%/*}/compass_e2e"
mkdir -p diag
${control ? "" : 'export COMPASS_ENV="${COMPASS_ENV:-development}"\n'}${e2eEnv ? `export ${e2eEnv}\n` : ""}${e2eServer}corepack pnpm run test:e2e:functional${specArgs}`),
  })
  return { reserve_mb: 8192, timeout_s: 2700, database: true, node: "22", env: ENV, steps, artifacts: ["test-results", "playwright-report"] }
}

/**
 * @param {string[]} args
 * @param {number} index
 */
function readFlagValue(args, index) {
  const flag = args[index]
  const value = args[index + 1]
  if (value === undefined || value === "" || value.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value`)
  }
  return value
}

/**
 * @param {string[]} args
 * @param {{ writeStdout?: (chunk: string) => unknown }} [options]
 */
export function runCli(args, { writeStdout = (chunk) => process.stdout.write(chunk) } = {}) {
  const specs = []
  let out
  let outPrefix
  let shard
  let shards
  let e2eEnv = ""
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === "--spec") specs.push(readFlagValue(args, index++))
    else if (arg === "--out") out = readFlagValue(args, index++)
    else if (arg === "--out-prefix") outPrefix = readFlagValue(args, index++)
    else if (arg === "--shard") shard = readFlagValue(args, index++)
    else if (arg === "--shards") shards = readFlagValue(args, index++)
    else if (arg === "--e2e-env") e2eEnv = readFlagValue(args, index++)
    else if (arg !== "--unflagged-assert" && arg !== "--control") {
      throw new Error(`Unknown flag "${arg}"`)
    }
  }
  const unflaggedAssert = args.includes("--unflagged-assert")
  const control = args.includes("--control")

  if (shards !== undefined) {
    if (shard !== undefined) throw new Error("Cannot combine --shards with --shard")
    if (out !== undefined) throw new Error("Cannot combine --shards with --out")
    if (!outPrefix) throw new Error("--shards requires --out-prefix <prefix>")
    if (!/^[1-9]\d*$/.test(shards)) throw new Error(`Invalid --shards "${shards}": expected an integer >= 1`)
    const total = Number(shards)
    fs.mkdirSync(path.dirname(outPrefix), { recursive: true })
    for (let index = 1; index <= total; index += 1) {
      const file = `${outPrefix}-${index}-of-${total}.json`
      const spec = buildTqSpec({ specs, unflaggedAssert, control, e2eEnv, shard: `${index}/${total}` })
      fs.writeFileSync(file, JSON.stringify(spec, null, 1))
      writeStdout(`${file}\n`)
    }
  } else {
    if (outPrefix !== undefined) throw new Error("--out-prefix requires --shards <N>")
    const spec = buildTqSpec({ specs, unflaggedAssert, control, e2eEnv, shard })
    const json = JSON.stringify(spec, null, 1)
    if (out) fs.writeFileSync(out, json)
    else writeStdout(json + "\n")
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runCli(process.argv.slice(2))
}
