import { spawnSync } from "node:child_process"
import { describe, expect, it } from "vitest"
import { SHARED_BROWSERS_PATH, SHARE_BROWSER_SCRIPT } from "@/lib/agent-sandbox"

describe("SHARE_BROWSER_SCRIPT", () => {
  it("fails the build on any error", () => {
    expect(SHARE_BROWSER_SCRIPT.split("\n")[0]).toBe("set -eo pipefail")
  })

  it("copies the cache to the shared path and makes it world-readable", () => {
    expect(SHARE_BROWSER_SCRIPT).toContain(`sudo cp -a ~/.cache/ms-playwright/. ${SHARED_BROWSERS_PATH}/`)
    expect(SHARE_BROWSER_SCRIPT).toContain(`sudo chmod -R a+rX ${SHARED_BROWSERS_PATH}`)
  })

  it("requires a chrome binary to exist and an unrelated user to be able to execute it", () => {
    expect(SHARE_BROWSER_SCRIPT).toContain(`find ${SHARED_BROWSERS_PATH} -type f -name chrome -print -quit`)
    expect(SHARE_BROWSER_SCRIPT).toContain('test -n "$CHROME"')
    expect(SHARE_BROWSER_SCRIPT).toContain('sudo -n -u nobody test -x "$CHROME"')
  })

  it("is valid bash", () => {
    expect(spawnSync("bash", ["-n", "-c", SHARE_BROWSER_SCRIPT]).status).toBe(0)
  })
})
