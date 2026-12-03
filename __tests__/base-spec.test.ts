import { describe, it, expect } from "vitest"
import {
  MAX_BASE_BYTES,
  emptyBase,
  findFormulaCycle,
  formulaReferences,
  normalizeBaseSpec,
  parseBaseSpec,
  serializeBaseSpec,
  validateBaseSpec,
} from "@/lib/base-spec"
import { DOC_TYPES, isBaseDocType, normalizeDocType } from "@/lib/doc-types"

const withUnknownKeys = `# Obsidian base authored elsewhere
x-top-level: keep me
compass:
  version: 1
  source:
    kind: opportunity
    futureKey: 7
filters:
  and:
    - 'status != "ARCHIVED"'
formulas:
  ice: 'round((impact * confidence) / max(effort, 1), 1)'
  stale: 'now() - updatedAt'
properties:
  formula.ice:
    displayName: "ICE Score"
    x-prop-key: [1, 2]
views:
  - type: table
    name: "Prioritized Grid" # trailing comment
    order:
      - title
      - formula.ice
    x-view-key:
      nested: true
  - type: gantt
    name: "Unknown view type"
    custom: yes
`

describe("DOC_TYPES", () => {
  it("includes BASE", () => {
    expect(DOC_TYPES).toContain("BASE")
    expect(normalizeDocType("BASE")).toBe("BASE")
    expect(isBaseDocType("BASE")).toBe(true)
    expect(isBaseDocType("CANVAS")).toBe(false)
  })
})

describe("emptyBase / normalizeBaseSpec", () => {
  it("emptyBase is valid", () => {
    expect(validateBaseSpec(emptyBase())).toEqual([])
    expect(emptyBase().views.length).toBeGreaterThan(0)
  })

  it("blank content becomes a valid default Base", () => {
    for (const blank of ["", "   \n\t"]) {
      const result = normalizeBaseSpec(blank)
      expect(result.ok).toBe(true)
      if (!result.ok) continue
      const reparsed = parseBaseSpec(result.content)
      expect(reparsed.ok).toBe(true)
      expect(reparsed.ok && reparsed.spec.views[0].type).toBe("table")
    }
  })

  it("returns valid content byte-for-byte (comments and formatting survive storage)", () => {
    const result = normalizeBaseSpec(withUnknownKeys)
    expect(result.ok && result.content).toBe(withUnknownKeys)
  })

  it("reports invalid content with an Invalid Base prefix", () => {
    const result = normalizeBaseSpec("views: []")
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toMatch(/^Invalid Base: .*at least one view/)
  })
})

describe("lossless round-trip", () => {
  it("preserves unknown keys at top level, in properties and in views, plus comments, on re-serialize", () => {
    const parsed = parseBaseSpec(withUnknownKeys)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.spec["x-top-level"]).toBe("keep me")
    expect(parsed.spec.properties?.["formula.ice"]?.["x-prop-key"]).toEqual([1, 2])
    expect(parsed.spec.views[0]["x-view-key"]).toEqual({ nested: true })
    expect(parsed.spec.views[1].custom).toBe("yes")
    // Untouched spec serializes identically.
    expect(serializeBaseSpec(parsed.spec, parsed.document)).toBe(withUnknownKeys)
  })

  it("keeps unknown keys and comments of untouched sections after an edit", () => {
    const parsed = parseBaseSpec(withUnknownKeys)
    if (!parsed.ok) throw new Error("fixture invalid")
    const edited = { ...parsed.spec, views: parsed.spec.views.map((v, i) => (i === 0 ? { ...v, name: "Renamed" } : v)) }
    const text = serializeBaseSpec(edited, parsed.document)
    expect(text).toContain("# Obsidian base authored elsewhere")
    expect(text).toContain("x-top-level: keep me")
    expect(text).toContain("futureKey: 7")
    expect(text).toContain("x-prop-key")

    const reparsed = parseBaseSpec(text)
    expect(reparsed.ok).toBe(true)
    if (!reparsed.ok) return
    expect(reparsed.spec.views[0].name).toBe("Renamed")
    expect(reparsed.spec.views[0]["x-view-key"]).toEqual({ nested: true })
    expect(reparsed.spec.views[1]).toEqual(parsed.spec.views[1])
    expect(reparsed.spec["x-top-level"]).toBe("keep me")
    expect(reparsed.spec.properties).toEqual(parsed.spec.properties)
  })

  it("keeps unknown property keys when only properties changes", () => {
    const parsed = parseBaseSpec(withUnknownKeys)
    if (!parsed.ok) throw new Error("fixture invalid")
    const properties = { ...parsed.spec.properties, "note.owner": { displayName: "Owner", "x-extra": "y" } }
    const reparsed = parseBaseSpec(serializeBaseSpec({ ...parsed.spec, properties }, parsed.document))
    expect(reparsed.ok && reparsed.spec.properties?.["formula.ice"]?.["x-prop-key"]).toEqual([1, 2])
    expect(reparsed.ok && reparsed.spec.properties?.["note.owner"]).toEqual({ displayName: "Owner", "x-extra": "y" })
    expect(reparsed.ok && reparsed.spec["x-top-level"]).toBe("keep me")
  })

  it("drops a section removed from the spec and preserves the rest", () => {
    const parsed = parseBaseSpec(withUnknownKeys)
    if (!parsed.ok) throw new Error("fixture invalid")
    const rest = { ...parsed.spec }
    delete rest.filters
    const reparsed = parseBaseSpec(serializeBaseSpec(rest, parsed.document))
    expect(reparsed.ok && reparsed.spec.filters).toBeUndefined()
    expect(reparsed.ok && reparsed.spec["x-top-level"]).toBe("keep me")
  })

  it("writes known sections in canonical order from scratch, unknown keys after", () => {
    const text = serializeBaseSpec({ views: [{ type: "table" }], "x-extra": 1, formulas: { a: "1" }, compass: { version: 1 } })
    const keys = text.split("\n").filter(l => /^\S[^:]*:/.test(l)).map(l => l.split(":")[0])
    expect(keys).toEqual(["compass", "formulas", "views", "x-extra"])
    expect(parseBaseSpec(text).ok).toBe(true)
  })
})

describe("formula cycles", () => {
  it("extracts formula references, ignoring string literals", () => {
    expect(formulaReferences("formula.a + formula.b * 2")).toEqual(["a", "b"])
    expect(formulaReferences('"formula.x" + formula["y"]')).toEqual(["y"])
  })

  it("finds direct, indirect and self cycles", () => {
    expect(findFormulaCycle({ a: "formula.b", b: "formula.a" })).toEqual(["a", "b", "a"])
    expect(findFormulaCycle({ a: "formula.b", b: "formula.c", c: "formula.a + 1" })).toEqual(["a", "b", "c", "a"])
    expect(findFormulaCycle({ a: "formula.a" })).toEqual(["a", "a"])
  })

  it("accepts a DAG (including a diamond) and unknown references", () => {
    expect(findFormulaCycle({ a: "1", b: "formula.a", c: "formula.a", d: "formula.b + formula.c + formula.missing" })).toBeNull()
  })

  it("rejects a cyclic Base with a clear error", () => {
    const parsed = parseBaseSpec("formulas:\n  a: formula.b\n  b: formula.a\nviews:\n  - type: table\n")
    expect(parsed.ok).toBe(false)
    expect(!parsed.ok && parsed.errors.join(" ")).toContain("dependency cycle: a -> b -> a")
  })

  it("handles a very long chain without overflowing the stack", () => {
    const formulas: Record<string, string> = {}
    for (let i = 0; i < 5000; i++) formulas[`f${i}`] = i === 4999 ? "1" : `formula.f${i + 1}`
    expect(findFormulaCycle(formulas)).toBeNull()
    formulas.f4999 = "formula.f0"
    expect(findFormulaCycle(formulas)?.length).toBe(5001)
  })
})

describe("size cap", () => {
  const head = "views:\n  - type: table\n# "

  it("exposes the 256 KB limit", () => {
    expect(MAX_BASE_BYTES).toBe(256_000)
  })

  it("accepts content at the limit and rejects one byte over", () => {
    const atLimit = head + "a".repeat(MAX_BASE_BYTES - head.length)
    expect(atLimit.length).toBe(MAX_BASE_BYTES)
    expect(parseBaseSpec(atLimit).ok).toBe(true)
    const over = parseBaseSpec(atLimit + "a")
    expect(over.ok).toBe(false)
    expect(!over.ok && over.errors[0]).toMatch(/larger than/)
  })

  it("counts bytes, not characters", () => {
    const multibyte = head + "é".repeat(Math.ceil((MAX_BASE_BYTES - head.length) / 2) + 1)
    expect(multibyte.length).toBeLessThan(MAX_BASE_BYTES)
    expect(parseBaseSpec(multibyte).ok).toBe(false)
    expect(normalizeBaseSpec(multibyte).ok).toBe(false)
  })
})

describe("invalid YAML and schema", () => {
  it.each([
    ["unterminated flow sequence", "views: [\n"],
    ["duplicate keys", "views:\n  - type: table\nviews:\n  - type: board\n"],
    ["multiple documents", "views:\n  - type: table\n---\nviews:\n  - type: board\n"],
    ["tab indentation", "views:\n\t- type: table\n"],
  ])("rejects %s", (_name, raw) => {
    const result = parseBaseSpec(raw)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.errors.length).toBeGreaterThan(0)
  })

  it("reports YAML syntax errors as Invalid YAML", () => {
    const result = parseBaseSpec("views: [\n")
    expect(!result.ok && result.errors[0]).toMatch(/^Invalid YAML:/)
  })

  it("rejects non-mapping documents", () => {
    for (const raw of ["- a\n- b\n", "just a string\n", "42\n"]) expect(parseBaseSpec(raw).ok).toBe(false)
  })

  it("rejects aliases and __proto__ keys", () => {
    expect(parseBaseSpec("a: &x 1\nb: *x\nviews:\n  - type: table\n").ok).toBe(false)
    expect(parseBaseSpec("__proto__:\n  x: 1\nviews:\n  - type: table\n").ok).toBe(false)
  })

  it("requires at least one view with a type", () => {
    expect(parseBaseSpec("filters: 'a'\n").ok).toBe(false)
    expect(parseBaseSpec("views: []\n").ok).toBe(false)
    expect(parseBaseSpec("views:\n  - name: x\n").ok).toBe(false)
  })

  it("validates filters, formulas, properties, compass source and views", () => {
    const check = (obj: Record<string, unknown>) => validateBaseSpec({ views: [{ type: "table" }], ...obj })
    expect(check({ filters: { and: ["a", { or: ["b", { not: ["c"] }] }] } })).toEqual([])
    expect(check({ filters: { xor: ["a"] } }).length).toBeGreaterThan(0)
    expect(check({ filters: { and: "a" } }).length).toBeGreaterThan(0)
    expect(check({ filters: 5 }).length).toBeGreaterThan(0)
    expect(check({ formulas: { "1bad": "x" } }).length).toBeGreaterThan(0)
    expect(check({ formulas: { ok: "" } }).length).toBeGreaterThan(0)
    expect(check({ properties: { a: "text" } }).length).toBeGreaterThan(0)
    expect(check({ properties: { a: null } })).toEqual([])
    expect(check({ compass: { source: { kind: "nonsense" } } }).length).toBeGreaterThan(0)
    expect(check({ compass: { source: { kind: "task" } } })).toEqual([])
    expect(validateBaseSpec({ views: [{ type: "table", sort: [{ property: "a", direction: "SIDEWAYS" }] }] }).length).toBeGreaterThan(0)
    expect(validateBaseSpec({ views: [{ type: "table", limit: -1 }] }).length).toBeGreaterThan(0)
  })

  it("bounds filter nesting depth", () => {
    let filter: unknown = "x"
    for (let i = 0; i < 40; i++) filter = { and: [filter] }
    expect(validateBaseSpec({ views: [{ type: "table" }], filters: filter }).join(" ")).toMatch(/nested deeper/)
  })
})
