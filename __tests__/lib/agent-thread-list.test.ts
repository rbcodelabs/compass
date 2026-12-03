import { describe, it, expect } from "vitest"
import { MAX_LIST_INDENT, nestSpawnedThreads } from "@/lib/agent-thread-list"

const row = (id: string, parentId?: string | null) => ({ id, parentId, title: id })
const order = (items: { id: string; depth: number }[]) => items.map((item) => item.id + ":" + item.depth)

describe("nestSpawnedThreads", () => {
  it("leaves an ordinary list exactly as it was", () => {
    expect(order(nestSpawnedThreads([row("a"), row("b"), row("c")]))).toEqual(["a:0", "b:0", "c:0"])
  })

  it("puts a child directly under its parent, indented, keeping the order of the rest", () => {
    const list = [row("a"), row("kid", "b"), row("b"), row("c")]
    expect(order(nestSpawnedThreads(list))).toEqual(["a:0", "b:0", "kid:1", "c:0"])
  })

  it("nests grandchildren one level further", () => {
    const list = [row("root"), row("kid", "root"), row("grand", "kid")]
    expect(order(nestSpawnedThreads(list))).toEqual(["root:0", "kid:1", "grand:2"])
  })

  it("never indents past the spawn depth limit", () => {
    const list = [row("r"), row("a", "r"), row("b", "a"), row("c", "b")]
    expect(nestSpawnedThreads(list).map((item) => item.depth)).toEqual([0, 1, 2, MAX_LIST_INDENT])
  })

  it("keeps a child whose parent is not in this list where it is, so nothing is hidden", () => {
    const list = [row("a"), row("orphan", "elsewhere"), row("b")]
    expect(order(nestSpawnedThreads(list))).toEqual(["a:0", "orphan:0", "b:0"])
  })

  it("keeps every row even when links form a cycle or point at themselves", () => {
    const cycle = nestSpawnedThreads([row("x", "y"), row("y", "x"), row("z", "z")])
    expect(cycle.map((item) => item.id).sort()).toEqual(["x", "y", "z"])
  })

  it("keeps the other fields of each row", () => {
    const [first] = nestSpawnedThreads([{ id: "a", parentId: null, title: "Kept", runStatus: "RUNNING" }])
    expect(first).toMatchObject({ title: "Kept", runStatus: "RUNNING", depth: 0 })
  })
})
