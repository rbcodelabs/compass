import { afterEach, expect, it, vi } from "vitest"
import { askAboutSelection, canAskAboutSelection, registerAskHandler } from "@/lib/ask-selection-bus"
import { artifactSelectionContext } from "@/lib/selection-context"

const ARTIFACT_ID = "11111111-2222-4333-8444-555555555555"

afterEach(() => {
  // A handler registered by a test must not leak into the next one.
  registerAskHandler(() => {})()
})

it("reports no listener until the palette registers, then hands the selection over", () => {
  expect(canAskAboutSelection()).toBe(false)
  expect(askAboutSelection("some text", null)).toBe(false)
  const handler = vi.fn()
  const unregister = registerAskHandler(handler)
  expect(canAskAboutSelection()).toBe(true)
  expect(askAboutSelection("some text", null)).toBe(true)
  expect(handler).toHaveBeenCalledWith("some text", null)
  unregister()
  expect(canAskAboutSelection()).toBe(false)
})

it("a stale unregister does not remove a newer handler", () => {
  const first = registerAskHandler(vi.fn())
  const second = vi.fn()
  registerAskHandler(second)
  first()
  expect(askAboutSelection("x", null)).toBe(true)
  expect(second).toHaveBeenCalled()
})

it("builds an artifact selection context from the page path", () => {
  const context = artifactSelectionContext({ id: ARTIFACT_ID, title: "  Pricing   prototype " }, "/acme/product/docs/artifacts/" + ARTIFACT_ID)
  expect(context).toMatchObject({ entityType: "artifact", entityId: ARTIFACT_ID, entityTitle: "Pricing prototype" })
  expect(context?.url).toContain("acme")
  expect(context?.url).toContain(ARTIFACT_ID)
})

it("has no context for an unusable id or path", () => {
  expect(artifactSelectionContext({ id: "not-an-id", title: "x" }, "/a/b/c")).toBeNull()
  expect(artifactSelectionContext({ id: ARTIFACT_ID, title: "x" }, "/")).toBeNull()
})
