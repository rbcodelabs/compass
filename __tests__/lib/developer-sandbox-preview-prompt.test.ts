import { afterEach, describe, expect, it, vi } from "vitest"
import { developerSandboxPrompt } from "@/lib/agent-github-access"

afterEach(() => vi.unstubAllEnvs())

describe("developerSandboxPrompt and the live preview", () => {
  it("says nothing about a Preview button by default", () => {
    expect(developerSandboxPrompt(false)).not.toMatch(/preview/i)
    expect(developerSandboxPrompt()).not.toMatch(/preview/i)
  })
  it("mentions it, hedged and with the detach instructions, when the preview is on", () => {
    const text = developerSandboxPrompt(true)
    expect(text).toMatch(/\*\*Preview\*\* button/)
    expect(text).toMatch(/setsid nohup/)
    expect(text).toMatch(/do not promise it/i)
  })
  it("follows the real configuration when called without an argument", () => {
    vi.stubEnv("LIVE_PREVIEW_ENABLED", "1")
    vi.stubEnv("PREVIEW_DOMAIN", "preview.example.net")
    vi.stubEnv("PREVIEW_TICKET_SECRET", "k".repeat(40))
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://compass.example.com")
    expect(developerSandboxPrompt()).toMatch(/\*\*Preview\*\* button/)
    vi.stubEnv("LIVE_PREVIEW_ENABLED", "")
    expect(developerSandboxPrompt()).not.toMatch(/preview/i)
  })
})
