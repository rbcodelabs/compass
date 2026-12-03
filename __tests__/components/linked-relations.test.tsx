// @vitest-environment jsdom
/**
 * LinkedRelations candidate loading: a slow load from an earlier open of the dialog must never overwrite
 * the candidates of the latest open (close and reopen while the first request is still in flight).
 */
import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react"
import "@testing-library/jest-dom/vitest"

vi.mock("@/components/panels/panel-context", () => ({
  usePanelContext: () => ({ openPanel: vi.fn(), notifyEntityMutated: vi.fn(), orgSlug: "acme", workspaceSlug: "product" }),
}))

import { LinkedRelations, type LinkedRelationOption } from "@/components/panels/linked-relations"

afterEach(cleanup)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe("LinkedRelations", () => {
  it("ignores a stale candidate load that resolves after the dialog was reopened", async () => {
    const first = deferred<LinkedRelationOption[]>()
    const second = deferred<LinkedRelationOption[]>()
    const loadCandidates = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    render(
      <LinkedRelations type="opportunity" linked={[]} noun="opportunity" plural="opportunities" empty="None" loadCandidates={loadCandidates}
        onAdd={async () => ({ ok: true })} onRemove={async () => ({ ok: true })} onChanged={() => {}} />,
    )
    const open = screen.getByRole("button", { name: "Link existing opportunity" })
    fireEvent.click(open)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    fireEvent.click(open)
    expect(loadCandidates).toHaveBeenCalledTimes(2)
    // The newer load answers first; the stale one answers late and must not replace it.
    await act(async () => { second.resolve([{ id: "b", title: "Newer" }]) })
    await act(async () => { first.resolve([{ id: "a", title: "Stale" }]) })
    const combo = await screen.findByRole("combobox")
    fireEvent.click(combo)
    expect(await screen.findByText("Newer")).toBeInTheDocument()
    expect(screen.queryByText("Stale")).not.toBeInTheDocument()
  })
})
