/**
 * Obsidian `.base` YAML spec: types, parsing, validation, formula cycle
 * detection and lossless serialization. Pure -- no React, no DB -- so the doc
 * layer (UI server actions, REST, MCP handlers, doc-fs) shares one definition of
 * "a valid Base", mirroring lib/json-canvas.ts. See the ADR "Docs-native Base
 * documents (docType BASE with .base YAML parity)".
 *
 * Interoperability rule: every key this module does not understand -- on the
 * top-level document, on `properties` entries and on individual `views[]`
 * entries -- is carried through untouched. The YAML is parsed with the `yaml`
 * package's `parseDocument` (a CST-preserving AST), and edits are applied back
 * onto that document, so comments and the key order of everything that did not
 * change survive a parse -> edit -> serialize cycle.
 *
 * Phase 1 deliberately validates structure only. Formula and filter expression
 * *syntax* belongs to the expression engine (lib/bases/formula.ts); here a
 * formula is a non-empty string and filters are and/or/not trees of strings.
 */

import { Document, isMap, isScalar, visit, parseDocument } from "yaml"

/** Maximum accepted `.base` size in UTF-8 bytes. Declarative specs are small; the cap keeps autosave and parsing fast. */
export const MAX_BASE_BYTES = 256_000

/** Reported validation/parse errors are capped so a pathological file cannot produce a huge message. */
const MAX_REPORTED_ERRORS = 20
/** Maximum nesting of and/or/not filter trees. */
export const MAX_FILTER_DEPTH = 16

/** `compass.source.kind` values (ADR section 2). `docs` is the default for plain Obsidian files. */
export const BASE_SOURCE_KINDS = ["docs", "opportunity", "solution", "experiment", "roadmap_item", "task", "feedback"] as const
export type BaseSourceKind = (typeof BASE_SOURCE_KINDS)[number]

/** Known view types. Unknown types are valid and preserved (read-only fallback in the UI). */
export const BASE_VIEW_TYPES = ["table", "board", "cards", "list"] as const

export const BASE_FORMULA_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/

/** Canonical order of the known top-level sections when a document is serialized from scratch. */
const SECTION_ORDER = ["compass", "filters", "formulas", "properties", "views"] as const

type Extra = { [key: string]: unknown }

/** A filter is an expression string or a recursive and/or/not tree (Obsidian `.base` syntax). */
export type BaseFilter = string | { and?: BaseFilter[]; or?: BaseFilter[]; not?: BaseFilter[] }

export type BaseView = Extra & {
  type: string
  name?: string
  filters?: BaseFilter
  order?: string[]
  sort?: Array<Extra & { property: string; direction?: string }>
  groupBy?: string | (Extra & { property: string; direction?: string })
  summaries?: Record<string, string>
  limit?: number
}

export type BaseCompassBlock = Extra & {
  version?: number
  source?: Extra & { kind?: BaseSourceKind; scope?: Extra }
}

export type BaseSpec = Extra & {
  compass?: BaseCompassBlock
  filters?: BaseFilter
  formulas?: Record<string, string>
  properties?: Record<string, (Extra & { displayName?: string }) | null>
  views: BaseView[]
}

/** The AST a spec was parsed from. Pass it back to serializeBaseSpec to keep comments and untouched formatting. */
export type BaseDocument = Document

export type BaseParseResult =
  | { ok: true; spec: BaseSpec; document: BaseDocument }
  | { ok: false; errors: string[] }

export type BaseNormalizeResult =
  | { ok: true; content: string; spec: BaseSpec }
  | { ok: false; error: string }

// ---------------------------------------------------------------------------
// Empty / default
// ---------------------------------------------------------------------------

/** A valid starting Base: one table view over Docs. */
export function emptyBase(): BaseSpec {
  return { views: [{ type: "table", name: "Table" }] }
}

// ---------------------------------------------------------------------------
// Formula dependency analysis
// ---------------------------------------------------------------------------

/** Replace string literals with spaces so `"formula.x"` inside text is not mistaken for a reference. */
function stripStringLiterals(expression: string): string {
  return expression.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, m => " ".repeat(m.length))
}

/** Names of the formulas an expression refers to via `formula.<name>` or `formula["<name>"]`. */
export function formulaReferences(expression: string): string[] {
  const refs = new Set<string>()
  for (const m of stripStringLiterals(expression).matchAll(/\bformula\s*\.\s*([a-zA-Z_][a-zA-Z0-9_]*)/g)) refs.add(m[1])
  for (const m of expression.matchAll(/\bformula\s*\[\s*(?:"([^"\\]*)"|'([^'\\]*)')\s*\]/g)) refs.add(m[1] ?? m[2])
  return [...refs]
}

/**
 * Finds a dependency cycle among formulas (a formula that, directly or through
 * others, refers to itself). Returns the cycle as an ordered name path that
 * starts and ends with the same name, or null when the graph is acyclic.
 */
export function findFormulaCycle(formulas: Record<string, string>): string[] | null {
  const names = Object.keys(formulas)
  const deps = new Map<string, string[]>()
  for (const name of names) deps.set(name, formulaReferences(formulas[name]).filter(ref => Object.prototype.hasOwnProperty.call(formulas, ref)))

  const WHITE = 0, GREY = 1, BLACK = 2
  const color = new Map<string, number>(names.map(n => [n, WHITE]))
  const stack: string[] = []

  // Iterative DFS: formulas come from untrusted YAML, so avoid recursion depth limits.
  for (const start of names) {
    if (color.get(start) !== WHITE) continue
    const frames: Array<{ name: string; next: number }> = [{ name: start, next: 0 }]
    color.set(start, GREY)
    stack.push(start)
    while (frames.length) {
      const frame = frames[frames.length - 1]
      const children = deps.get(frame.name) ?? []
      if (frame.next >= children.length) {
        color.set(frame.name, BLACK)
        stack.pop()
        frames.pop()
        continue
      }
      const child = children[frame.next++]
      const state = color.get(child)
      if (state === GREY) return [...stack.slice(stack.indexOf(child)), child]
      if (state === WHITE) {
        color.set(child, GREY)
        stack.push(child)
        frames.push({ name: child, next: 0 })
      }
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function describe(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "a list"
  return typeof value === "object" ? "a mapping" : `a ${typeof value}`
}

function validateFilter(value: unknown, path: string, errors: string[], depth = 0): void {
  if (typeof value === "string") {
    if (value.trim() === "") errors.push(`${path} must not be an empty expression`)
    return
  }
  if (!isPlainObject(value)) {
    errors.push(`${path} must be an expression string or an and/or/not tree, got ${describe(value)}`)
    return
  }
  if (depth >= MAX_FILTER_DEPTH) {
    errors.push(`${path} is nested deeper than ${MAX_FILTER_DEPTH} levels`)
    return
  }
  const keys = Object.keys(value)
  if (keys.length !== 1 || !["and", "or", "not"].includes(keys[0])) {
    errors.push(`${path} must have exactly one of and, or, not`)
    return
  }
  const children = value[keys[0]]
  if (!Array.isArray(children)) {
    errors.push(`${path}.${keys[0]} must be a list`)
    return
  }
  children.forEach((child, i) => validateFilter(child, `${path}.${keys[0]}[${i}]`, errors, depth + 1))
}

function validateStringMap(value: unknown, path: string, errors: string[]): void {
  if (!isPlainObject(value)) {
    errors.push(`${path} must be a mapping, got ${describe(value)}`)
    return
  }
  for (const [k, v] of Object.entries(value)) if (typeof v !== "string") errors.push(`${path}.${k} must be a string, got ${describe(v)}`)
}

function validateView(view: unknown, path: string, errors: string[]): void {
  if (!isPlainObject(view)) {
    errors.push(`${path} must be a mapping, got ${describe(view)}`)
    return
  }
  if (typeof view.type !== "string" || view.type.trim() === "") errors.push(`${path}.type is required and must be a non-empty string`)
  if (view.name !== undefined && typeof view.name !== "string") errors.push(`${path}.name must be a string`)
  if (view.filters !== undefined) validateFilter(view.filters, `${path}.filters`, errors)
  if (view.order !== undefined) {
    if (!Array.isArray(view.order) || view.order.some(p => typeof p !== "string")) errors.push(`${path}.order must be a list of property names`)
  }
  if (view.sort !== undefined) {
    if (!Array.isArray(view.sort)) errors.push(`${path}.sort must be a list`)
    else {
      view.sort.forEach((entry, i) => {
        if (!isPlainObject(entry) || typeof entry.property !== "string" || entry.property === "") errors.push(`${path}.sort[${i}].property is required`)
        else if (entry.direction !== undefined && !(typeof entry.direction === "string" && ["ASC", "DESC"].includes(entry.direction.toUpperCase()))) {
          errors.push(`${path}.sort[${i}].direction must be ASC or DESC`)
        }
      })
    }
  }
  if (view.groupBy !== undefined && typeof view.groupBy !== "string" && !(isPlainObject(view.groupBy) && typeof view.groupBy.property === "string")) {
    errors.push(`${path}.groupBy must be a property name or a { property, direction } mapping`)
  }
  if (view.summaries !== undefined) validateStringMap(view.summaries, `${path}.summaries`, errors)
  if (view.limit !== undefined && !(typeof view.limit === "number" && Number.isInteger(view.limit) && view.limit >= 0)) {
    errors.push(`${path}.limit must be a non-negative integer`)
  }
}

/** Validates a parsed value against the `.base` schema. Returns human-readable errors (empty when valid). */
export function validateBaseSpec(value: unknown): string[] {
  const errors: string[] = []
  if (!isPlainObject(value)) return [`A Base must be a YAML mapping at the top level, got ${describe(value)}`]

  if (value.compass !== undefined) {
    const c = value.compass
    if (!isPlainObject(c)) errors.push(`compass must be a mapping, got ${describe(c)}`)
    else {
      if (c.version !== undefined && !(typeof c.version === "number" && Number.isInteger(c.version) && c.version >= 1)) errors.push("compass.version must be a positive integer")
      if (c.source !== undefined) {
        if (!isPlainObject(c.source)) errors.push(`compass.source must be a mapping, got ${describe(c.source)}`)
        else {
          const kind = c.source.kind
          if (kind !== undefined && !(typeof kind === "string" && (BASE_SOURCE_KINDS as readonly string[]).includes(kind))) {
            errors.push(`compass.source.kind must be one of ${BASE_SOURCE_KINDS.join(", ")}`)
          }
          if (c.source.scope !== undefined && !isPlainObject(c.source.scope)) errors.push("compass.source.scope must be a mapping")
        }
      }
    }
  }

  if (value.filters !== undefined) validateFilter(value.filters, "filters", errors)

  if (value.formulas !== undefined) {
    const formulas = value.formulas
    if (!isPlainObject(formulas)) errors.push(`formulas must be a mapping of name to expression, got ${describe(formulas)}`)
    else {
      const valid: Record<string, string> = {}
      for (const [name, expr] of Object.entries(formulas)) {
        if (!BASE_FORMULA_NAME.test(name)) errors.push(`formulas.${name}: name must match ${BASE_FORMULA_NAME.source}`)
        else if (typeof expr !== "string" || expr.trim() === "") errors.push(`formulas.${name} must be a non-empty expression string`)
        else valid[name] = expr
      }
      const cycle = findFormulaCycle(valid)
      if (cycle) errors.push(`formulas contain a dependency cycle: ${cycle.join(" -> ")}`)
    }
  }

  if (value.properties !== undefined) {
    if (!isPlainObject(value.properties)) errors.push(`properties must be a mapping, got ${describe(value.properties)}`)
    else {
      for (const [name, config] of Object.entries(value.properties)) {
        if (config !== null && !isPlainObject(config)) errors.push(`properties.${name} must be a mapping, got ${describe(config)}`)
        else if (config && config.displayName !== undefined && typeof config.displayName !== "string") errors.push(`properties.${name}.displayName must be a string`)
      }
    }
  }

  if (!Array.isArray(value.views) || value.views.length === 0) errors.push("views must be a list with at least one view")
  else value.views.forEach((view, i) => validateView(view, `views[${i}]`, errors))

  return errors
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

const encoder = new TextEncoder()

function byteLength(raw: string): number {
  return encoder.encode(raw).length
}

/**
 * Parses and validates `.base` YAML. Rejects oversize input, invalid or
 * multi-document YAML, aliases/anchors (no expansion attacks), `__proto__` keys
 * and anything that fails schema validation. An empty body is not a valid Base
 * here; use normalizeBaseSpec to treat it as a blank new document.
 */
export function parseBaseSpec(raw: string): BaseParseResult {
  if (byteLength(raw) > MAX_BASE_BYTES) return { ok: false, errors: [`Base is larger than the ${MAX_BASE_BYTES}-byte limit`] }

  const document = parseDocument(raw, { uniqueKeys: true, prettyErrors: true })
  if (document.errors.length) {
    return { ok: false, errors: document.errors.slice(0, MAX_REPORTED_ERRORS).map(e => `Invalid YAML: ${e.message.split("\n")[0]}`) }
  }

  const structural: string[] = []
  visit(document, {
    Alias() {
      structural.push("YAML aliases and anchors are not supported in a Base")
      return visit.BREAK
    },
    Pair(_key, pair) {
      if (isScalar(pair.key) && pair.key.value === "__proto__") {
        structural.push('The key "__proto__" is not allowed')
        return visit.BREAK
      }
    },
  })
  if (structural.length) return { ok: false, errors: structural }
  if (!isMap(document.contents)) {
    return { ok: false, errors: [`A Base must be a YAML mapping at the top level`] }
  }

  const value = document.toJS({ maxAliasCount: 0 }) as unknown
  const errors = validateBaseSpec(value)
  if (errors.length) return { ok: false, errors: errors.slice(0, MAX_REPORTED_ERRORS) }
  return { ok: true, spec: value as BaseSpec, document }
}

// ---------------------------------------------------------------------------
// Serialize
// ---------------------------------------------------------------------------

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const ak = Object.keys(ao)
  const bk = Object.keys(bo)
  return ak.length === bk.length && ak.every(k => Object.prototype.hasOwnProperty.call(bo, k) && deepEqual(ao[k], bo[k]))
}

/** Order keys for a document written from scratch: known sections first (canonical order), unknown keys after, in insertion order. */
function canonicalOrder(spec: BaseSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of SECTION_ORDER) if (spec[key] !== undefined) out[key] = spec[key]
  for (const key of Object.keys(spec)) if (!(key in out) && spec[key] !== undefined) out[key] = spec[key]
  return out
}

/**
 * Serializes a spec to `.base` YAML.
 *
 * With `base` (the document from parseBaseSpec) the result is the original
 * document with only the changed top-level sections replaced: comments, key
 * order and formatting of every untouched section survive, and unknown keys are
 * never dropped. A changed section is re-emitted whole, so comments *inside* it
 * are lost. Without `base` the YAML is written from scratch in canonical
 * section order.
 */
export function serializeBaseSpec(spec: BaseSpec, base?: BaseDocument): string {
  if (!base) return new Document(canonicalOrder(spec)).toString({ flowCollectionPadding: false })
  const doc = base.clone()
  const current = (doc.toJS({ maxAliasCount: 0 }) ?? {}) as Record<string, unknown>
  for (const key of Object.keys(current)) if (spec[key] === undefined) doc.delete(key)
  for (const key of Object.keys(spec)) {
    if (spec[key] === undefined) continue
    if (!deepEqual(current[key], spec[key])) doc.set(key, doc.createNode(spec[key]))
  }
  return doc.toString({ flowCollectionPadding: false })
}

// ---------------------------------------------------------------------------
// Normalize (storage entry point)
// ---------------------------------------------------------------------------

/**
 * Validates Base content for storage and returns the canonical string.
 * An empty/whitespace body is a freshly created doc and becomes emptyBase().
 * Valid content is returned byte-for-byte as given, so user comments and
 * formatting survive storage.
 */
export function normalizeBaseSpec(raw: string): BaseNormalizeResult {
  if (raw.trim() === "") {
    const spec = emptyBase()
    return { ok: true, content: serializeBaseSpec(spec), spec }
  }
  const parsed = parseBaseSpec(raw)
  if (!parsed.ok) return { ok: false, error: `Invalid Base: ${parsed.errors.join("; ")}` }
  return { ok: true, content: raw, spec: parsed.spec }
}
