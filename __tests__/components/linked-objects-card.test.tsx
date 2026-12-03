// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"

vi.mock("@/components/thinking-model/thinking-model-provider", () => ({
  useLabels: () => ({ opportunity: { singular: "Opportunity" }, solution: { singular: "Solution" } }),
}))

import { LinkedObjectsCard } from "@/components/agent/linked-objects-card"
import type { ConversationObjectLink } from "@/lib/links/conversation-links"

afterEach(cleanup)

const item = (n: number, over: Partial<ConversationObjectLink> = {}): ConversationObjectLink =>
  ({ linkId: `l${n}`, entityType: "OPPORTUNITY", entityId: `e${n}`, title: `Thing ${n}`, kind: "CREATED", ...over }) as ConversationObjectLink

const renderCard = (items: ConversationObjectLink[]) => render(<LinkedObjectsCard items={items} orgSlug="org" workspaceSlug="ws" />)

describe("LinkedObjectsCard", () => {
  it("renders nothing without items", () => {
    const { container } = renderCard([])
    expect(container).toBeEmptyDOMElement()
  })

  it("shows entity cards with a Created / Mentioned badge that link to the object", () => {
    renderCard([item(1), item(2, { kind: "MENTIONS", entityType: "SOLUTION" })])
    const rows = screen.getAllByTestId("linked-object")
    expect(within(rows[0]).getByText("Created")).toBeInTheDocument()
    expect(within(rows[1]).getByText("Mentioned")).toBeInTheDocument()
    expect(within(rows[1]).getByText("Solution")).toBeInTheDocument()
    expect(within(rows[0]).getByRole("link", { name: "Thing 1", exact: true })).toHaveAttribute("href", expect.stringContaining("/org/ws/"))
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("collapses to 3 behind a Show all N toggle that scrolls", () => {
    renderCard([1, 2, 3, 4, 5].map((n) => item(n)))
    expect(screen.getAllByTestId("linked-object")).toHaveLength(3)
    expect(screen.getAllByRole("list")[0]).toHaveClass("max-h-72", "overflow-y-auto")
    const toggle = screen.getByRole("button", { name: "Show all 5" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(toggle)
    expect(screen.getAllByTestId("linked-object")).toHaveLength(5)
    fireEvent.click(screen.getByRole("button", { name: "Show less" }))
    expect(screen.getAllByTestId("linked-object")).toHaveLength(3)
  })
})
