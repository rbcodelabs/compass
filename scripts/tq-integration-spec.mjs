#!/usr/bin/env node
/**
 * Generates the `tq submit --profile custom --spec FILE` spec that runs Compass's real-Postgres
 * integration suites against a worker's disposable Postgres 16 container.
 *
 *   # Full integration suite (default):
 *   node scripts/tq-integration-spec.mjs --out /tmp/compass-integration.json
 *   tq submit --repo rbcodelabs/compass --sha <pushed 40-hex> --profile custom --spec /tmp/compass-integration.json --wait --json
 *
 *   # Targeted file(s):
 *   node scripts/tq-integration-spec.mjs --file __tests__/work-item-sequence.integration.test.ts --out /tmp/compass-integration.json
 *
 * Reserve sizing: measured peak ~1,018 MB (integration step across the full suite) + 1,024 MB job DB
 * -> 3,072 MB gives comfortable headroom while staying in the small-worker band (<= 3,072 MB).
 */
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

export const INTEGRATION_RESERVE_MB = 3072

const ENV = {
  NEXT_TELEMETRY_DISABLED: "1",
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  PGSSLMODE: "disable",
}

/**
 * tq runs every step as `bash -c "<run>"` with no `-e`, so a multi-line step reports only its LAST command's status.
 * Every multi-line step therefore starts with this.
 * Heap sizing is deliberately absent here: pnpm scripts own it (scripts/run-gate.mjs), whatever NODE_OPTIONS tq injects.
 */
export const STRICT = "set -euo pipefail"
/** @param {string} body */
const strict = (body) => `${STRICT}\n${body}`

/** @param {string} value */
function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * @param {{ files?: string[] }} [options]
 * @returns {{ reserve_mb: number, timeout_s: number, database: boolean, node: string, env: Record<string, string>, steps: { name: string, run: string }[], artifacts: string[] }}
 */
export function buildTqIntegrationSpec({ files = [] } = {}) {
  const integrationBody =
    files.length > 0
      ? `U="\${DATABASE_URL%/*}/compass_e2e"
U="postgresql://\${U#*://}"
export INTEGRATION_TEST_DATABASE_URL="$U"
corepack pnpm run test --maxWorkers=2 --reporter=default --reporter=json --outputFile.json=integration-results.json ${files.map(shellQuote).join(" ")}`
      : `U="\${DATABASE_URL%/*}/compass_e2e"
U="postgresql://\${U#*://}"
export INTEGRATION_TEST_DATABASE_URL="$U"
LIST="$(node scripts/integration-tests.mjs list)"
[ -n "$LIST" ]
mapfile -t FILES <<< "$LIST"
echo "Running \${#FILES[@]} integration files"
corepack pnpm run test --maxWorkers=2 --reporter=default --reporter=json --outputFile.json=integration-results.json "\${FILES[@]}"
node scripts/integration-tests.mjs check integration-results.json`

  const steps = [
    { name: "install", run: "corepack pnpm install --frozen-lockfile" },
    { name: "create-e2e-db", run: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'create database compass_e2e'` },
    { name: "prisma-generate", run: "corepack pnpm exec prisma generate" },
    {
      name: "prepare-dev-schema",
      run: strict(`export DATABASE_URL="\${DATABASE_URL%/*}/compass_e2e"\nE2E_ISOLATED_DATABASE=1 corepack pnpm e2e:db:prepare`),
    },
    { name: "integration", run: strict(integrationBody) },
  ]

  return {
    reserve_mb: INTEGRATION_RESERVE_MB,
    timeout_s: 1800,
    database: true,
    node: "22",
    env: ENV,
    steps,
    artifacts: ["integration-results.json"],
  }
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
  const files = []
  let out
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === "--file") files.push(readFlagValue(args, index++))
    else if (arg === "--out") out = readFlagValue(args, index++)
    else throw new Error(`Unknown flag "${arg}"`)
  }
  const spec = buildTqIntegrationSpec({ files })
  const json = JSON.stringify(spec, null, 2)
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, json + "\n")
  } else {
    writeStdout(json + "\n")
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runCli(process.argv.slice(2))
}
