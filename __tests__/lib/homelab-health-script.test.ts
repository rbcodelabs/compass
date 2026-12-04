import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

const BIN_DIR = resolve(__dirname, "../../deploy/selfhost/homelab/bin")
const HEALTH_SH = join(BIN_DIR, "health.sh")
const UPGRADE_SH = join(BIN_DIR, "upgrade.sh")
const AUTO_UPGRADE_SH = join(BIN_DIR, "auto-upgrade.sh")

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function runHealthWithStubs(opts: {
  tunnelEnabled: boolean
  tunnelActive: boolean
  localSbxActive: boolean
  sandboxApiOk?: boolean
}) {
  const dir = mkdtempSync(join(tmpdir(), "compass-health-test-"))
  tempDirs.push(dir)

  const writeStub = (name: string, body: string) => {
    const p = join(dir, name)
    writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`, "utf8")
    chmodSync(p, 0o755)
  }

  writeStub(
    "systemctl",
    `
case "$2:$4" in
  is-enabled:compass-sbx-tunnel) exit ${opts.tunnelEnabled ? 0 : 1} ;;
  is-active:compass-sbx-tunnel)  exit ${opts.tunnelActive ? 0 : 1} ;;
  is-active:compass-sbx-podman)  exit ${opts.localSbxActive ? 0 : 1} ;;
  is-active:compass-lan-test-pg|is-active:compass-lan-test-app) exit 0 ;;
  show:*) echo "/usr/bin/podman --tmpdir /run/user/1000/compass-sbx-tmp system service" ; exit 0 ;;
  *) exit 0 ;;
esac`,
  )
  writeStub(
    "podman",
    `
if [ "$1" = "exec" ] && [ "$3" = "podman" ]; then
  exit ${opts.sandboxApiOk === false ? 1 : 0}
fi
if [ "$1" = "inspect" ]; then
  echo "localhost/compass-lan-test:current e1014ede3"
  exit 0
fi
exit 0`,
  )
  writeStub("curl", "exit 0")
  writeStub("df", 'printf "Avail\\n40G\\n"')

  const res = spawnSync("bash", [HEALTH_SH], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      COMPASS_HOME: dir,
    },
    encoding: "utf8",
  })
  return { status: res.status, stdout: res.stdout, stderr: res.stderr }
}

describe("homelab health.sh runner-topology checks", () => {
  it("passes bash -n syntax checks on health.sh, upgrade.sh, and auto-upgrade.sh", () => {
    for (const script of [HEALTH_SH, UPGRADE_SH, AUTO_UPGRADE_SH]) {
      execFileSync("bash", ["-n", script])
    }
  })

  it("succeeds in split-runner tunnel mode when compass-sbx-tunnel is active and local compass-sbx-podman is stopped", () => {
    const res = runHealthWithStubs({ tunnelEnabled: true, tunnelActive: true, localSbxActive: false })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain("ok    unit compass-sbx-tunnel active")
    expect(res.stdout).toContain("ok    sandbox API answers")
    expect(res.stdout).not.toContain("FAIL  unit compass-sbx-podman active")
  })

  it("fails in split-runner tunnel mode when compass-sbx-tunnel is enabled but inactive", () => {
    const res = runHealthWithStubs({ tunnelEnabled: true, tunnelActive: false, localSbxActive: false })
    expect(res.status).toBe(1)
    expect(res.stdout).toContain("FAIL  unit compass-sbx-tunnel active")
  })

  it("checks local compass-sbx-podman when compass-sbx-tunnel is not enabled", () => {
    const ok = runHealthWithStubs({ tunnelEnabled: false, tunnelActive: false, localSbxActive: true })
    expect(ok.status).toBe(0)
    expect(ok.stdout).toContain("ok    unit compass-sbx-podman active")

    const fail = runHealthWithStubs({ tunnelEnabled: false, tunnelActive: false, localSbxActive: false })
    expect(fail.status).toBe(1)
    expect(fail.stdout).toContain("FAIL  unit compass-sbx-podman active")
  })
})
