import { describe, expect, it } from "vitest";
import {
  MAX_AST_DEPTH,
  MAX_EVAL_STEPS_PER_ROW,
  MAX_EXPR_LENGTH,
  MAX_FORMULAS,
  MAX_STRING_LENGTH,
  compileFilter,
  compileFormulas,
  createQueryContext,
  createRowContext,
  evaluateExpression,
  evaluateFilter,
  evaluateFormula,
  formatCell,
  isCellError,
  parseExpression,
  summarize,
  type CellValue,
  type FormulaRow,
} from "@/lib/bases/formula";

const NOW = Date.UTC(2026, 11, 2, 15, 30, 0); // 2026-12-02T15:30:00Z

function evalWith(
  src: string,
  row: FormulaRow = { note: {} },
  formulas: Record<string, string> = {},
): CellValue {
  const parsed = parseExpression(src);
  if (!parsed.ok) return { error: parsed.error };
  const rc = createRowContext(createQueryContext({ now: NOW }), compileFormulas(formulas), row);
  return evaluateExpression(parsed.ast, rc);
}

const date = (iso: string) => ({ kind: "date", ms: Date.parse(iso) });

describe("parser: literals, precedence, references", () => {
  it("evaluates arithmetic with precedence and parentheses", () => {
    expect(evalWith("1 + 2 * 3")).toBe(7);
    expect(evalWith("(1 + 2) * 3")).toBe(9);
    expect(evalWith("10 % 4 - 1")).toBe(1);
    expect(evalWith("-3 + 5")).toBe(2);
  });

  it("evaluates comparison and logic with short-circuiting", () => {
    expect(evalWith("1 < 2 && 2 <= 2")).toBe(true);
    expect(evalWith('"a" == "a" || 1 / 0')).toBe(true); // right side never runs
    expect(evalWith("false && 1 / 0")).toBe(false);
    expect(evalWith("!(1 > 2)")).toBe(true);
  });

  it("resolves bare, note., file., formula. and links. references", () => {
    const row: FormulaRow = {
      note: { effort: 4, title: "Hello" },
      file: { name: "doc" },
      links: { feedback: { count: 3, ids: ["a", "b", "c"], titles: ["A", "B", "C"] } },
    };
    expect(evalWith("effort", row)).toBe(4);
    expect(evalWith("note.effort * 2", row)).toBe(8);
    expect(evalWith("file.name", row)).toBe("doc");
    expect(evalWith("links.feedback.count", row)).toBe(3);
    expect(evalWith('links.feedback.titles.join(", ")', row)).toBe("A, B, C");
    expect(evalWith("links.missing.count", row)).toBe(0);
    expect(evalWith("formula.double", row, { double: "effort * 2" })).toBe(8);
    expect(evalWith("missing", row)).toBeNull();
  });

  it("supports string-keyed property segments", () => {
    expect(evalWith('note["my prop"] + 1', { note: { "my prop": 2 } })).toBe(3);
  });

  it("reports syntax errors without throwing", () => {
    for (const src of ["", "   ", "1 +", "(1", "1 2", "foo(", "'abc", "a @ b", "1 ? 2 : 3", '"\\q"']) {
      const r = parseExpression(src);
      expect(r.ok, src).toBe(false);
    }
    expect(parseExpression(42 as unknown as string).ok).toBe(false);
  });

  it("rejects unknown functions, methods and bad arity at parse time", () => {
    expect(parseExpression("nope(1)")).toMatchObject({ ok: false, code: "UNKNOWN_FUNCTION" });
    expect(parseExpression("x.nope()")).toMatchObject({ ok: false, code: "UNKNOWN_FUNCTION" });
    expect(parseExpression("if(1, 2)")).toMatchObject({ ok: false, code: "ARITY" });
    expect(parseExpression("now(1)")).toMatchObject({ ok: false, code: "ARITY" });
  });
});

describe("value semantics", () => {
  it("propagates null through arithmetic and treats null comparisons as false", () => {
    expect(evalWith("missing + 1")).toBeNull();
    expect(evalWith("missing > 1")).toBe(false);
    expect(evalWith("missing == null")).toBe(true);
    expect(evalWith("missing != null")).toBe(false);
  });

  it("concatenates strings and primitives", () => {
    expect(evalWith('"a" + "b"')).toBe("ab");
    expect(evalWith('"n=" + 3')).toBe("n=3");
  });

  it("does date and duration arithmetic", () => {
    const row = { note: { updatedAt: new Date(NOW - 3 * 86_400_000) } };
    expect(evalWith("(now() - updatedAt).days", row)).toBe(3);
    expect(evalWith("round((now() - updatedAt).days, 0)", row)).toBe(3);
    expect(evalWith("(now() - updatedAt).hours", row)).toBe(72);
    expect(evalWith("date('2026-12-01') < date('2026-12-02')")).toBe(true);
    expect(evalWith("date('2026-12-02') - date('2026-12-01')")).toEqual({ kind: "duration", ms: 86_400_000 });
    expect(evalWith("date('2026-12-02').year")).toBe(2026);
    expect(evalWith("date('2026-12-02T10:05:09Z').format('YYYY/MM/DD HH:mm:ss')")).toBe("2026/12/02 10:05:09");
  });

  it("captures now() and today() once per query", () => {
    const q = createQueryContext({ now: NOW });
    const compiled = compileFormulas({});
    const ast = (parseExpression("now()") as { ok: true; ast: never }).ast;
    const a = evaluateExpression(ast, createRowContext(q, compiled, { note: {} }));
    // Real time passes between rows; every row must still see the same instant.
    const spinUntil = Date.now() + 5;
    while (Date.now() < spinUntil) { /* wait */ }
    const b = evaluateExpression(ast, createRowContext(q, compiled, { note: {} }));
    expect(a).toEqual({ kind: "date", ms: NOW });
    expect(b).toEqual(a);
    expect(evalWith("today()")).toEqual(date("2026-12-02T00:00:00Z"));
  });

  it("implements the built-in function library", () => {
    expect(evalWith("if(1 > 2, 'a', 'b')")).toBe("b");
    expect(evalWith("coalesce(missing, null, 5)")).toBe(5);
    expect(evalWith("round(2.345, 2)")).toBe(2.35);
    expect(evalWith("floor(2.9) + ceil(2.1) + abs(-1)")).toBe(6);
    expect(evalWith("min(3, 1, 2)")).toBe(1);
    expect(evalWith("max(tags)", { note: { tags: [1, 9, 4] } })).toBe(9);
    expect(evalWith("lower('AbC') + upper('x') + trim('  y ')")).toBe("abcXy");
    expect(evalWith("len('abcd')")).toBe(4);
    expect(evalWith("'abcd'.length")).toBe(4);
    expect(evalWith("contains('hello', 'ell')")).toBe(true);
    expect(evalWith("tags.contains('b')", { note: { tags: ["a", "b"] } })).toBe(true);
    expect(evalWith("startsWith('hello', 'he') && endsWith('hello', 'lo')")).toBe(true);
    expect(evalWith("length(tags)", { note: { tags: ["a", "b"] } })).toBe(2);
    expect(evalWith("join(tags, '-')", { note: { tags: ["a", "b"] } })).toBe("a-b");
  });

  it("matches the ADR example formulas", () => {
    const row = { note: { impact: 8, confidence: 5, effort: 3, updatedAt: new Date(NOW - 10 * 86_400_000) } };
    const f = {
      ice: "round((impact * confidence) / max(effort, 1), 1)",
      days_stale: "round((now() - updatedAt).days, 0)",
    };
    const rc = createRowContext(createQueryContext({ now: NOW }), compileFormulas(f), row);
    expect(evaluateFormula("ice", rc)).toBe(13.3);
    expect(evaluateFormula("days_stale", rc)).toBe(10);
  });
});

describe("per-cell error isolation", () => {
  it("turns runtime failures into { error } and never throws", () => {
    for (const src of ["1 / 0", "1 % 0", "'a' - 1", "'a' < 1", "round('x')", "round(1, 99)", "date('nope')", "-'a'", "max()", "(1).days"]) {
      const v = evalWith(src);
      expect(isCellError(v), src).toBe(true);
    }
  });

  it("isolates a failing formula from its siblings", () => {
    const rc = createRowContext(
      createQueryContext({ now: NOW }),
      compileFormulas({ bad: "1 / 0", good: "2 + 2", dependsOnBad: "formula.bad + 1" }),
      { note: {} },
    );
    expect(isCellError(evaluateFormula("bad", rc))).toBe(true);
    expect(evaluateFormula("good", rc)).toBe(4);
    expect(evaluateFormula("dependsOnBad", rc)).toMatchObject({ error: "Division by zero" });
  });

  it("does not evaluate the unchosen branch of if() or later coalesce args", () => {
    expect(evalWith("if(true, 1, 1 / 0)")).toBe(1);
    expect(evalWith("coalesce(1, 1 / 0)")).toBe(1);
  });

  it("renders errors as #ERR", () => {
    expect(formatCell({ error: "boom" })).toBe("#ERR");
    expect(formatCell(null)).toBe("");
    expect(formatCell(["a", 2])).toBe("a, 2");
  });
});

describe("sandbox: prototype and host access", () => {
  const blocked = [
    "__proto__",
    "constructor",
    "prototype",
    "note.__proto__",
    "note.constructor",
    "note.constructor.constructor",
    "note.prototype",
    "x.constructor",
    "constructor.constructor('return 1')()",
    'note["__proto__"]',
    'note["constructor"]',
    'note["prototype"]',
    "formula.__proto__",
    "links.__proto__.count",
    "toString()",
  ];
  for (const src of blocked) {
    it(`rejects ${src}`, () => {
      const parsed = parseExpression(src);
      if (parsed.ok) {
        // Anything the parser lets through must still be inert at eval time.
        const v = evalWith(src, { note: {} });
        expect(v === null || isCellError(v) || v === 0, src).toBe(true);
      } else {
        expect(parsed.ok).toBe(false);
      }
    });
  }

  it("blocks at lex time with a BLOCKED_NAME code", () => {
    for (const src of ["__proto__", "a.constructor", 'a["prototype"]']) {
      expect(parseExpression(src)).toMatchObject({ ok: false, code: "BLOCKED_NAME" });
    }
  });

  it("only reads own properties of the row", () => {
    // Inherited names must look absent, not resolve to Object.prototype members.
    for (const name of ["toString", "hasOwnProperty", "valueOf", "isPrototypeOf"]) {
      expect(evalWith(name, { note: {} }), name).toBeNull();
      expect(evalWith(`note.${name}`, { note: {} }), name).toBeNull();
    }
    expect(evalWith("file.toString", { note: {} })).toBeNull();
    expect(evalWith("links.toString.count", { note: {} })).toBe(0);
  });

  it("is not polluted or escaped by row data keyed with prototype names", () => {
    const polluted = JSON.parse('{"__proto__": {"x": 1}, "constructor": 5, "a": 1}');
    const row: FormulaRow = { note: polluted };
    expect(evalWith("a", row)).toBe(1);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it("cannot call arbitrary host functions", () => {
    for (const src of ["eval('1')", "Function('return 1')()", "require('fs')", "process.exit()", "globalThis", "window.alert(1)", "import('x')", "a.call()", "a.apply()"]) {
      const v = parseExpression(src);
      if (v.ok) expect(isCellError(evalWith(src)) || evalWith(src) === null, src).toBe(true);
      else expect(v.ok).toBe(false);
    }
  });

  it("uses no eval / new Function in the implementation", async () => {
    const { readFileSync } = await import("node:fs");
    const code = readFileSync(new URL("../lib/bases/formula.ts", import.meta.url), "utf8")
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("*") && !l.trimStart().startsWith("//"))
      .join("\n");
    expect(code).not.toMatch(/\beval\s*\(/);
    expect(code).not.toMatch(/new\s+Function\b/);
    expect(code).not.toMatch(/\bimport\s*\(/);
    expect(code).not.toMatch(/\brequire\s*\(/);
  });
});

describe("sandbox: resource bounds", () => {
  it("rejects expressions longer than MAX_EXPR_LENGTH", () => {
    expect(parseExpression("1" + "+1".repeat(MAX_EXPR_LENGTH))).toMatchObject({ ok: false, code: "LENGTH" });
    expect(parseExpression("x".repeat(MAX_EXPR_LENGTH)).ok).toBe(true);
    expect(parseExpression("x".repeat(MAX_EXPR_LENGTH + 1))).toMatchObject({ ok: false, code: "LENGTH" });
  });

  it("rejects deeply nested parentheses, calls and unary chains", () => {
    const depth = MAX_AST_DEPTH + 4;
    expect(parseExpression("(".repeat(depth) + "1" + ")".repeat(depth))).toMatchObject({ ok: false, code: "DEPTH" });
    expect(parseExpression("abs(".repeat(depth) + "1" + ")".repeat(depth))).toMatchObject({ ok: false, code: "DEPTH" });
    expect(parseExpression("!".repeat(depth) + "true")).toMatchObject({ ok: false, code: "DEPTH" });
    expect(parseExpression("-".repeat(500) + "1")).toMatchObject({ ok: false });
  });

  it("rejects long left-associative chains whose AST is too deep", () => {
    const chain = Array.from({ length: MAX_AST_DEPTH + 2 }, () => "1").join("+");
    expect(parseExpression(chain)).toMatchObject({ ok: false, code: "DEPTH" });
  });

  it("accepts expressions exactly at the depth limit", () => {
    const chain = Array.from({ length: MAX_AST_DEPTH - 1 }, () => "1").join("+");
    expect(parseExpression(chain).ok).toBe(true);
  });

  it("enforces MAX_EVAL_STEPS_PER_ROW", () => {
    // Densest legal shape: max(1+1, ... x16) = 49 nodes in 63 chars, depth 4.
    const inner = `max(${Array.from({ length: 16 }, () => "1+1").join(",")})`;
    const outer = (n: number) => `max(${Array.from({ length: n }, () => inner).join(",")})`;
    // 4 groups = 4*49 + 1 = 197 steps: allowed.
    expect(isCellError(evalWith(outer(4)))).toBe(false);
    // 7 groups = 7*49 + 1 = 344 steps, still inside MAX_EXPR_LENGTH: must stop at the budget.
    expect(outer(7).length).toBeLessThanOrEqual(MAX_EXPR_LENGTH);
    expect(parseExpression(outer(7)).ok).toBe(true);
    expect(evalWith(outer(7))).toMatchObject({ error: expect.stringContaining(String(MAX_EVAL_STEPS_PER_ROW)) });
  });

  it("budgets each formula separately and memoises per row", () => {
    const group = "(1+1+1+1+1+1+1)";
    const big = `max(${Array.from({ length: 16 }, () => group).join(",")})`; // 209 steps
    const rc = createRowContext(
      createQueryContext({ now: NOW }),
      compileFormulas({ a: big, b: "formula.a + formula.a + formula.a" }),
      { note: {} },
    );
    // b would cost 3 x 209 if dependencies shared its budget; it must not.
    expect(evaluateFormula("b", rc)).toBe(21);
  });

  it("enforces MAX_QUERY_EVAL_MS and fails remaining cells fast", () => {
    let clock = 0;
    const q = createQueryContext({ now: NOW, clock: () => clock, maxEvalMs: 250 });
    const compiled = compileFormulas({});
    const ast = (parseExpression("1+2") as { ok: true; ast: never }).ast;
    const first = createRowContext(q, compiled, { note: {} });
    expect(evaluateExpression(ast, first)).toBe(3);
    clock = 251;
    const second = createRowContext(q, compiled, { note: {} });
    expect(evaluateExpression(ast, second)).toMatchObject({ error: expect.stringContaining("250ms") });
    expect(q.timedOut).toBe(true);
    clock = 0; // even if the clock misbehaves, a timed-out query stays timed out
    expect(isCellError(evaluateExpression(ast, createRowContext(q, compiled, { note: {} })))).toBe(true);
  });

  it("checks time inside long evaluations, not just between cells", () => {
    let clock = 0;
    const q = createQueryContext({ now: NOW, clock: () => (clock += 100), maxEvalMs: 250 });
    const group = "(1+1+1+1+1+1+1)";
    const src = `max(${Array.from({ length: 16 }, () => group).join(",")})`;
    const ast = (parseExpression(src) as { ok: true; ast: never }).ast;
    const v = evaluateExpression(ast, createRowContext(q, compileFormulas({}), { note: {} }));
    expect(v).toMatchObject({ error: expect.stringContaining("250ms") });
  });

  it("caps string results", () => {
    const row = { note: { s: "x".repeat(MAX_STRING_LENGTH) } };
    expect(isCellError(evalWith("s + 'y'", row))).toBe(true);
    const list = { note: { l: Array.from({ length: 900 }, () => "xxxxxxxxxxxx") } };
    expect(isCellError(evalWith("l.join(',')", list))).toBe(true);
  });

  it("is safe against regex-style catastrophic input in date()", () => {
    const evil = "2026-12-02T" + "1".repeat(50_000) + "!";
    const t0 = Date.now();
    expect(isCellError(evalWith("date(s)", { note: { s: evil } }))).toBe(true);
    expect(Date.now() - t0).toBeLessThan(250);
  });

  it("bounds list coercion from hostile row data", () => {
    const big = Array.from({ length: 50_000 }, (_, i) => i);
    expect(evalWith("length(l)", { note: { l: big } })).toBe(1_000);
    let nested: unknown = 1;
    for (let i = 0; i < 100; i++) nested = [nested];
    expect(evalWith("l == null", { note: { l: nested } })).toBe(false); // outer list kept
    expect(() => evalWith("l", { note: { l: nested } })).not.toThrow();
  });
});

describe("formula DAG and cycles", () => {
  it("orders dependencies first", () => {
    const c = compileFormulas({ c: "formula.b + 1", b: "formula.a + 1", a: "1" });
    expect(c.errors.size).toBe(0);
    expect(c.order).toEqual(["a", "b", "c"]);
  });

  it("rejects self, direct and indirect cycles with a clear error", () => {
    const self = compileFormulas({ a: "formula.a + 1" });
    expect(self.errors.get("a")).toMatch(/Circular reference: a -> a/);
    const direct = compileFormulas({ a: "formula.b", b: "formula.a", ok: "1" });
    expect(direct.errors.get("a")).toMatch(/Circular reference/);
    expect(direct.errors.get("b")).toMatch(/Circular reference/);
    expect(direct.formulas.has("ok")).toBe(true);
    const indirect = compileFormulas({ a: "formula.b", b: "formula.c", c: "formula.a" });
    expect([...indirect.errors.keys()].sort()).toEqual(["a", "b", "c"]);
  });

  it("evaluates cyclic references as errors, never recursing", () => {
    const c = compileFormulas({ a: "formula.b", b: "formula.a" });
    const rc = createRowContext(createQueryContext({ now: NOW }), c, { note: {} });
    expect(isCellError(evaluateFormula("a", rc))).toBe(true);
  });

  it("flags unknown, invalid and bad-named formulas", () => {
    const c = compileFormulas({ a: "formula.nope", b: "1 +", "bad name": "1", constructor: "1", c: "formula.b" });
    expect(c.errors.get("a")).toMatch(/Unknown formula/);
    expect(c.errors.get("b")).toBeDefined();
    expect(c.errors.get("bad name")).toMatch(/Invalid formula name/);
    expect(c.errors.get("constructor")).toMatch(/Invalid formula name/);
    expect(c.errors.get("c")).toMatch(/invalid formula "b"/);
    expect(c.formulas.size).toBe(0);
  });

  it("caps the number of formulas", () => {
    const many = Object.fromEntries(Array.from({ length: MAX_FORMULAS + 1 }, (_, i) => [`f${i}`, "1"]));
    const c = compileFormulas(many);
    expect(c.formulas.size).toBe(0);
    expect(c.errors.size).toBe(MAX_FORMULAS + 1);
  });

  it("survives a __proto__ key in the formula map", () => {
    const hostile = JSON.parse('{"__proto__": "1", "ok": "2"}');
    const c = compileFormulas(hostile);
    expect(c.errors.get("__proto__")).toBeDefined();
    expect(c.formulas.get("ok")?.source).toBe("2");
  });
});

describe("filters", () => {
  const rows: FormulaRow[] = [
    { note: { status: "OPEN", impact: 5, tags: ["a"] } },
    { note: { status: "ARCHIVED", impact: 9, tags: [] } },
    { note: { status: "OPEN", impact: 1 } },
  ];
  const run = (spec: unknown) => {
    const c = compileFilter(spec);
    if (!c.ok) throw new Error(c.error);
    const q = createQueryContext({ now: NOW });
    return rows.map((r) => evaluateFilter(c.filter, createRowContext(q, compileFormulas({}), r)));
  };

  it("supports string, and, or, not trees", () => {
    expect(run('status != "ARCHIVED"')).toEqual([true, false, true]);
    expect(run({ and: ['status == "OPEN"', "impact > 2"] })).toEqual([true, false, false]);
    expect(run({ or: ["impact > 8", "impact < 2"] })).toEqual([false, true, true]);
    expect(run({ not: ['status == "ARCHIVED"'] })).toEqual([true, false, true]);
    expect(run({ and: [{ or: ["impact > 8", 'status == "OPEN"'] }, { not: ["impact < 2"] }] })).toEqual([true, true, false]);
  });

  it("excludes rows whose filter expression errors instead of failing the query", () => {
    expect(run("impact / (impact - 5) > 0")).toEqual([false, true, false]);
  });

  it("rejects malformed and oversized filters", () => {
    expect(compileFilter(42).ok).toBe(false);
    expect(compileFilter({ and: "x" }).ok).toBe(false);
    expect(compileFilter({ xor: ["1"] }).ok).toBe(false);
    expect(compileFilter({ and: ["1"], or: ["1"] }).ok).toBe(false);
    expect(compileFilter("1 +").ok).toBe(false);
    let deep: unknown = "true";
    for (let i = 0; i < MAX_AST_DEPTH + 2; i++) deep = { and: [deep] };
    expect(compileFilter(deep)).toMatchObject({ ok: false, error: expect.stringContaining("nesting") });
    const wide = { and: Array.from({ length: 100 }, () => "true") };
    expect(compileFilter(wide)).toMatchObject({ ok: false, error: expect.stringContaining("nodes") });
  });

  it("blocks prototype access inside filters", () => {
    expect(compileFilter("note.constructor == 1").ok).toBe(false);
  });
});

describe("summaries", () => {
  const cells: CellValue[] = [1, 2, 3, null, "", { error: "x" }, 2];
  it("computes numeric aggregates ignoring null, non-numbers and error cells", () => {
    expect(summarize("Sum", cells)).toBe(8);
    expect(summarize("Average", cells)).toBe(2);
    expect(summarize("Min", cells)).toBe(1);
    expect(summarize("Max", cells)).toBe(3);
    expect(summarize("Sum", ["a", null])).toBeNull();
  });
  it("computes count-style aggregates", () => {
    expect(summarize("Count", cells)).toBe(6);
    expect(summarize("Filled", cells)).toBe(4);
    expect(summarize("Empty", cells)).toBe(2);
    expect(summarize("Unique", cells)).toBe(4); // 1,2,3,""
    expect(summarize("Checked", [true, false, true, null])).toBe(2);
    expect(summarize("Unchecked", [true, false, true, null])).toBe(1);
  });
  it("supports Min/Max over dates", () => {
    const a = { kind: "date" as const, ms: 100 };
    const b = { kind: "date" as const, ms: 200 };
    expect(summarize("Min", [b, a])).toEqual(a);
    expect(summarize("Max", [b, a])).toEqual(b);
  });
  it("returns an error cell rather than Infinity on overflow", () => {
    expect(summarize("Sum", [Number.MAX_VALUE, Number.MAX_VALUE])).toMatchObject({ error: expect.any(String) });
  });
});
