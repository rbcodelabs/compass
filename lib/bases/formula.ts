/**
 * Sandboxed formula and filter expression engine for Bases (TASK-222).
 *
 * A pure TypeScript lexer, recursive-descent parser and bounded AST evaluator.
 * Zero React / Prisma / Node-only dependencies so the server query path and
 * client-side live validation share one implementation.
 *
 * Sandbox properties (each one is asserted by __tests__/bases-formula.test.ts):
 *  - No `eval`, `new Function`, dynamic import, or regex over user input.
 *    Expressions are interpreted by walking a closed AST.
 *  - Identifiers named `__proto__`, `constructor` or `prototype` are rejected
 *    at lex time, including inside `["..."]` property segments.
 *  - Row data is only ever read with an own-property check, and function /
 *    method lookups use closed `switch` tables, never object property access
 *    keyed by user input.
 *  - Hard budgets: MAX_EXPR_LENGTH, MAX_AST_DEPTH, MAX_EVAL_STEPS_PER_ROW,
 *    MAX_QUERY_EVAL_MS (plus MAX_STRING_LENGTH and MAX_FORMULAS).
 *  - Deterministic: now() and today() are captured once per query context.
 *  - Per-cell error isolation: evaluation never throws; a failing cell yields
 *    `{ error }`, rendered `#ERR` by formatCell().
 *
 * Step budget semantics: every AST node visited costs one step. Each top-level
 * expression evaluation (one filter leaf, one formula, one view cell) gets its
 * own MAX_EVAL_STEPS_PER_ROW budget. A `formula.x` reference is memoised per
 * row and evaluated under its own fresh budget, so the cost of a dependency
 * never depends on which expression happened to reach it first.
 */

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const MAX_EXPR_LENGTH = 512;
export const MAX_AST_DEPTH = 16;
export const MAX_EVAL_STEPS_PER_ROW = 256;
export const MAX_QUERY_EVAL_MS = 250;
/** Cap on any string produced by concatenation / join so a formula cannot blow up memory. */
export const MAX_STRING_LENGTH = 10_000;
/** Cap on the number of formulas in one Base and on filter tree size. */
export const MAX_FORMULAS = 64;
export const MAX_FILTER_NODES = 64;
const MAX_LIST_LENGTH = 1_000;
const MAX_LIST_NESTING = 3;

const BLOCKED_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const MS_PER_SECOND = 1_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

export interface DateValue {
  kind: "date";
  ms: number;
}
export interface DurationValue {
  kind: "duration";
  ms: number;
}
export type FormulaValue =
  | null
  | boolean
  | number
  | string
  | DateValue
  | DurationValue
  | FormulaValue[];
export interface CellError {
  error: string;
}
export type CellValue = FormulaValue | CellError;

export function isCellError(v: unknown): v is CellError {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    typeof (v as { error?: unknown }).error === "string"
  );
}

export class FormulaError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FormulaError";
  }
}

function fail(code: string, message: string): never {
  throw new FormulaError(code, message);
}

const dateOf = (ms: number): DateValue => ({ kind: "date", ms });
const durationOf = (ms: number): DurationValue => ({ kind: "duration", ms });

function isDate(v: FormulaValue): v is DateValue {
  return typeof v === "object" && v !== null && !Array.isArray(v) && v.kind === "date";
}
function isDuration(v: FormulaValue): v is DurationValue {
  return typeof v === "object" && v !== null && !Array.isArray(v) && v.kind === "duration";
}

function describe(v: FormulaValue): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "list";
  if (isDate(v)) return "date";
  if (isDuration(v)) return "duration";
  return typeof v;
}

/** Coerce arbitrary row data into a FormulaValue. Unknown shapes become null. */
export function toFormulaValue(input: unknown, nesting = 0): FormulaValue {
  if (input === null || input === undefined) return null;
  if (typeof input === "boolean" || typeof input === "string") return input;
  if (typeof input === "number") return Number.isFinite(input) ? input : null;
  if (input instanceof Date) {
    const ms = input.getTime();
    return Number.isNaN(ms) ? null : dateOf(ms);
  }
  if (Array.isArray(input)) {
    if (nesting >= MAX_LIST_NESTING) return null;
    const out: FormulaValue[] = [];
    const n = Math.min(input.length, MAX_LIST_LENGTH);
    for (let i = 0; i < n; i++) out.push(toFormulaValue(input[i], nesting + 1));
    return out;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

type Token =
  | { k: "num"; v: number; pos: number }
  | { k: "str"; v: string; pos: number }
  | { k: "id"; v: string; pos: number }
  | { k: "op"; v: string; pos: number }
  | { k: "eof"; pos: number };

const TWO_CHAR_OPS = new Set(["==", "!=", "<=", ">=", "&&", "||"]);
const ONE_CHAR_OPS = new Set([
  "+", "-", "*", "/", "%", "<", ">", "!", "(", ")", ",", ".", "[", "]",
]);

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}
function isIdStart(c: string): boolean {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_";
}
function isIdPart(c: string): boolean {
  return isIdStart(c) || isDigit(c);
}

function assertNotBlocked(name: string, pos: number): void {
  if (BLOCKED_NAMES.has(name)) {
    fail("BLOCKED_NAME", `Access to "${name}" is not allowed (at ${pos})`);
  }
}

function lex(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if (isDigit(c)) {
      const start = i;
      while (i < src.length && isDigit(src[i])) i++;
      if (src[i] === "." && i + 1 < src.length && isDigit(src[i + 1])) {
        i++;
        while (i < src.length && isDigit(src[i])) i++;
      }
      tokens.push({ k: "num", v: Number(src.slice(start, i)), pos: start });
      continue;
    }
    if (c === '"' || c === "'") {
      const start = i;
      i++;
      let out = "";
      let closed = false;
      while (i < src.length) {
        const ch = src[i];
        if (ch === c) {
          closed = true;
          i++;
          break;
        }
        if (ch === "\\") {
          const esc = src[i + 1];
          if (esc === "n") out += "\n";
          else if (esc === "t") out += "\t";
          else if (esc === "\\" || esc === '"' || esc === "'") out += esc;
          else fail("PARSE", `Invalid escape sequence at ${i}`);
          i += 2;
          continue;
        }
        out += ch;
        i++;
      }
      if (!closed) fail("PARSE", `Unterminated string starting at ${start}`);
      tokens.push({ k: "str", v: out, pos: start });
      continue;
    }
    if (isIdStart(c)) {
      const start = i;
      while (i < src.length && isIdPart(src[i])) i++;
      const name = src.slice(start, i);
      assertNotBlocked(name, start);
      tokens.push({ k: "id", v: name, pos: start });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ k: "op", v: two, pos: i });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.has(c)) {
      tokens.push({ k: "op", v: c, pos: i });
      i++;
      continue;
    }
    fail("PARSE", `Unexpected character "${c}" at ${i}`);
  }
  tokens.push({ k: "eof", pos: src.length });
  return tokens;
}

// ---------------------------------------------------------------------------
// AST + function table
// ---------------------------------------------------------------------------

export type BinOp =
  | "||" | "&&" | "==" | "!=" | "<" | "<=" | ">" | ">="
  | "+" | "-" | "*" | "/" | "%";

export type Ast =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "bool"; v: boolean }
  | { t: "null" }
  | { t: "ref"; path: string[] }
  | { t: "un"; op: "!" | "-"; a: Ast }
  | { t: "bin"; op: BinOp; l: Ast; r: Ast }
  | { t: "call"; name: string; args: Ast[] }
  | { t: "member"; obj: Ast; name: string }
  | { t: "method"; obj: Ast; name: string; args: Ast[] };

/** [minArgs, maxArgs] for every callable name. Closed table; lookups go through a Map. */
const FUNCTION_ARITY: ReadonlyMap<string, readonly [number, number]> = new Map([
  ["if", [3, 3]],
  ["coalesce", [1, 16]],
  ["round", [1, 2]],
  ["floor", [1, 1]],
  ["ceil", [1, 1]],
  ["abs", [1, 1]],
  ["min", [1, 16]],
  ["max", [1, 16]],
  ["now", [0, 0]],
  ["today", [0, 0]],
  ["date", [1, 1]],
  ["format", [2, 2]],
  ["lower", [1, 1]],
  ["upper", [1, 1]],
  ["len", [1, 1]],
  ["contains", [2, 2]],
  ["startsWith", [2, 2]],
  ["endsWith", [2, 2]],
  ["trim", [1, 1]],
  ["length", [1, 1]],
  ["join", [2, 2]],
]);

/** Names callable as `value.name(args)`. The receiver becomes the first argument. */
const METHOD_NAMES: ReadonlySet<string> = new Set([
  "format", "lower", "upper", "trim", "contains", "startsWith", "endsWith",
  "join", "round", "floor", "ceil", "abs", "len", "length",
]);

const NAMESPACES: ReadonlySet<string> = new Set(["note", "file", "formula", "links"]);

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

class Parser {
  private pos = 0;
  private nest = 0;
  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos];
  }
  private next(): Token {
    return this.tokens[this.pos++];
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.k === "op" && t.v === v;
  }
  private expectOp(v: string): void {
    if (!this.isOp(v)) {
      fail("PARSE", `Expected "${v}" at ${this.peek().pos}`);
    }
    this.pos++;
  }
  private enter(): void {
    if (++this.nest > MAX_AST_DEPTH) {
      fail("DEPTH", `Expression nesting exceeds ${MAX_AST_DEPTH} levels`);
    }
  }
  private leave(): void {
    this.nest--;
  }

  parseProgram(): Ast {
    const ast = this.parseOr();
    if (this.peek().k !== "eof") {
      fail("PARSE", `Unexpected token at ${this.peek().pos}`);
    }
    return ast;
  }

  private parseBinary(
    ops: readonly BinOp[],
    sub: () => Ast,
  ): Ast {
    let left = sub();
    for (;;) {
      const t = this.peek();
      if (t.k === "op" && (ops as readonly string[]).includes(t.v)) {
        this.pos++;
        const right = sub();
        left = { t: "bin", op: t.v as BinOp, l: left, r: right };
      } else {
        return left;
      }
    }
  }

  private parseOr = (): Ast => this.parseBinary(["||"], this.parseAnd);
  private parseAnd = (): Ast => this.parseBinary(["&&"], this.parseEq);
  private parseEq = (): Ast => this.parseBinary(["==", "!="], this.parseCmp);
  private parseCmp = (): Ast =>
    this.parseBinary(["<", "<=", ">", ">="], this.parseAdd);
  private parseAdd = (): Ast => this.parseBinary(["+", "-"], this.parseMul);
  private parseMul = (): Ast => this.parseBinary(["*", "/", "%"], this.parseUnary);

  private parseUnary = (): Ast => {
    const t = this.peek();
    if (t.k === "op" && (t.v === "!" || t.v === "-")) {
      this.pos++;
      this.enter();
      const a = this.parseUnary();
      this.leave();
      return { t: "un", op: t.v, a };
    }
    return this.parsePostfix();
  };

  private parseArgs(): Ast[] {
    const args: Ast[] = [];
    this.expectOp("(");
    if (!this.isOp(")")) {
      for (;;) {
        this.enter();
        args.push(this.parseOr());
        this.leave();
        if (this.isOp(",")) {
          this.pos++;
          continue;
        }
        break;
      }
    }
    this.expectOp(")");
    return args;
  }

  private checkArity(name: string, argc: number, pos: number): void {
    const arity = FUNCTION_ARITY.get(name);
    if (!arity) fail("UNKNOWN_FUNCTION", `Unknown function "${name}" at ${pos}`);
    if (argc < arity[0] || argc > arity[1]) {
      fail(
        "ARITY",
        `${name}() takes ${arity[0] === arity[1] ? arity[0] : `${arity[0]}-${arity[1]}`} argument(s), got ${argc}`,
      );
    }
  }

  private parsePostfix(): Ast {
    let node = this.parsePrimary();
    for (;;) {
      if (!this.isOp(".")) return node;
      this.pos++;
      const nameTok = this.next();
      if (nameTok.k !== "id") {
        fail("PARSE", `Expected a name after "." at ${nameTok.pos}`);
      }
      if (this.isOp("(")) {
        if (!METHOD_NAMES.has(nameTok.v)) {
          fail("UNKNOWN_FUNCTION", `Unknown method "${nameTok.v}" at ${nameTok.pos}`);
        }
        const args = this.parseArgs();
        this.checkArity(nameTok.v, args.length + 1, nameTok.pos);
        node = { t: "method", obj: node, name: nameTok.v, args };
      } else if (node.t === "ref") {
        node = { t: "ref", path: [...node.path, nameTok.v] };
      } else {
        node = { t: "member", obj: node, name: nameTok.v };
      }
    }
  }

  private parsePrimary(): Ast {
    const t = this.next();
    switch (t.k) {
      case "num":
        return { t: "num", v: t.v };
      case "str":
        return { t: "str", v: t.v };
      case "id": {
        if (t.v === "true") return { t: "bool", v: true };
        if (t.v === "false") return { t: "bool", v: false };
        if (t.v === "null") return { t: "null" };
        if (this.isOp("(")) {
          const args = this.parseArgs();
          this.checkArity(t.v, args.length, t.pos);
          return { t: "call", name: t.v, args };
        }
        const ref: Ast = { t: "ref", path: [t.v] };
        // `note["my prop"]` style segments.
        while (this.isOp("[")) {
          this.pos++;
          const key = this.next();
          if (key.k !== "str") fail("PARSE", `Expected a string key at ${key.pos}`);
          assertNotBlocked(key.v, key.pos);
          this.expectOp("]");
          ref.path.push(key.v);
        }
        return ref;
      }
      case "op":
        if (t.v === "(") {
          this.enter();
          const inner = this.parseOr();
          this.leave();
          this.expectOp(")");
          return inner;
        }
        return fail("PARSE", `Unexpected "${t.v}" at ${t.pos}`);
      default:
        return fail("PARSE", "Unexpected end of expression");
    }
  }
}

export function astDepth(node: Ast): number {
  switch (node.t) {
    case "un":
      return 1 + astDepth(node.a);
    case "bin":
      return 1 + Math.max(astDepth(node.l), astDepth(node.r));
    case "call":
      return 1 + node.args.reduce((m, a) => Math.max(m, astDepth(a)), 0);
    case "member":
      return 1 + astDepth(node.obj);
    case "method":
      return 1 + Math.max(astDepth(node.obj), ...node.args.map(astDepth));
    default:
      return 1;
  }
}

export type ParseResult =
  | { ok: true; ast: Ast }
  | { ok: false; error: string; code: string };

/** Parse and statically validate one expression. Never throws. */
export function parseExpression(src: unknown): ParseResult {
  try {
    if (typeof src !== "string") fail("PARSE", "Expression must be a string");
    if (src.length > MAX_EXPR_LENGTH) {
      fail("LENGTH", `Expression exceeds ${MAX_EXPR_LENGTH} characters`);
    }
    if (src.trim() === "") fail("PARSE", "Expression is empty");
    const ast = new Parser(lex(src)).parseProgram();
    // Left-associative chains grow depth without parser recursion, so the
    // structural depth is checked on the finished tree as well.
    if (astDepth(ast) > MAX_AST_DEPTH) {
      fail("DEPTH", `Expression depth exceeds ${MAX_AST_DEPTH} levels`);
    }
    return { ok: true, ast };
  } catch (e) {
    if (e instanceof FormulaError) return { ok: false, error: e.message, code: e.code };
    return { ok: false, error: "Invalid expression", code: "PARSE" };
  }
}

// ---------------------------------------------------------------------------
// Query + row context
// ---------------------------------------------------------------------------

export interface QueryContextOptions {
  /** Epoch ms used for now()/today(). Defaults to Date.now() at creation. */
  now?: number;
  /** Monotonic clock in ms, injectable for tests. Defaults to performance.now / Date.now. */
  clock?: () => number;
  maxEvalMs?: number;
}

export interface QueryContext {
  readonly nowMs: number;
  readonly todayMs: number;
  /** True once the MAX_QUERY_EVAL_MS budget was exceeded; later cells fail fast. */
  timedOut: boolean;
  checkTime(): void;
}

export function createQueryContext(opts: QueryContextOptions = {}): QueryContext {
  const nowMs = opts.now ?? Date.now();
  const clock =
    opts.clock ??
    (typeof performance !== "undefined" ? () => performance.now() : () => Date.now());
  const limit = opts.maxEvalMs ?? MAX_QUERY_EVAL_MS;
  const start = clock();
  const ctx: QueryContext = {
    nowMs,
    todayMs: Math.floor(nowMs / MS_PER_DAY) * MS_PER_DAY,
    timedOut: false,
    checkTime() {
      if (ctx.timedOut || clock() - start > limit) {
        ctx.timedOut = true;
        fail("TIME_LIMIT", `Query evaluation exceeded ${limit}ms`);
      }
    },
  };
  return ctx;
}

export interface LinkRollup {
  count: number;
  ids: string[];
  titles: string[];
}

export interface FormulaRow {
  /** Bare / `note.` properties: entity fields, custom fields, Doc.metadata keys. */
  note: Record<string, unknown>;
  /** `file.` properties (docs source). */
  file?: Record<string, unknown>;
  /** `links.<relation>.count|ids|titles` rollups. */
  links?: Record<string, LinkRollup>;
}

function own(obj: object | undefined, key: string): unknown {
  if (!obj) return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key)
    ? (obj as Record<string, unknown>)[key]
    : undefined;
}

export interface CompiledFormula {
  name: string;
  source: string;
  ast: Ast;
  deps: string[];
}

export interface CompiledFormulas {
  formulas: ReadonlyMap<string, CompiledFormula>;
  /** Dependency-first evaluation order. */
  order: string[];
  /** Per-formula validation error (parse error, missing dependency, cycle). */
  errors: ReadonlyMap<string, string>;
}

export interface RowContext {
  query: QueryContext;
  compiled: CompiledFormulas;
  row: FormulaRow;
  memo: Map<string, CellValue>;
  inProgress: Set<string>;
}

export function createRowContext(
  query: QueryContext,
  compiled: CompiledFormulas,
  row: FormulaRow,
): RowContext {
  return { query, compiled, row, memo: new Map(), inProgress: new Set() };
}

// ---------------------------------------------------------------------------
// Formula compilation (validation, dependency order, cycle detection)
// ---------------------------------------------------------------------------

const FORMULA_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function collectFormulaRefs(node: Ast, out: Set<string>): void {
  switch (node.t) {
    case "ref":
      if (node.path[0] === "formula" && node.path.length > 1) out.add(node.path[1]);
      return;
    case "un":
      collectFormulaRefs(node.a, out);
      return;
    case "bin":
      collectFormulaRefs(node.l, out);
      collectFormulaRefs(node.r, out);
      return;
    case "call":
      node.args.forEach((a) => collectFormulaRefs(a, out));
      return;
    case "member":
      collectFormulaRefs(node.obj, out);
      return;
    case "method":
      collectFormulaRefs(node.obj, out);
      node.args.forEach((a) => collectFormulaRefs(a, out));
      return;
    default:
      return;
  }
}

export function compileFormulas(input: Record<string, string>): CompiledFormulas {
  const errors = new Map<string, string>();
  const parsed = new Map<string, CompiledFormula>();
  const names = Object.keys(input);

  if (names.length > MAX_FORMULAS) {
    for (const n of names) errors.set(n, `A Base may define at most ${MAX_FORMULAS} formulas`);
    return { formulas: new Map(), order: [], errors };
  }

  for (const name of names) {
    if (!FORMULA_NAME_RE.test(name) || BLOCKED_NAMES.has(name)) {
      errors.set(name, `Invalid formula name "${name}"`);
      continue;
    }
    const src = input[name];
    const res = parseExpression(src);
    if (!res.ok) {
      errors.set(name, res.error);
      continue;
    }
    const refs = new Set<string>();
    collectFormulaRefs(res.ast, refs);
    parsed.set(name, { name, source: src, ast: res.ast, deps: [...refs] });
  }

  // Missing / invalid dependencies.
  for (const f of parsed.values()) {
    for (const dep of f.deps) {
      if (!parsed.has(dep) && !errors.has(f.name)) {
        errors.set(
          f.name,
          errors.has(dep) || Object.prototype.hasOwnProperty.call(input, dep)
            ? `Depends on invalid formula "${dep}"`
            : `Unknown formula "${dep}"`,
        );
      }
    }
  }

  // DFS cycle detection + topological order.
  const order: string[] = [];
  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  const stack: string[] = [];
  const visit = (name: string): void => {
    const s = state.get(name);
    if (s === 2) return;
    if (s === 1) {
      const cycle = [...stack.slice(stack.indexOf(name)), name];
      const msg = `Circular reference: ${cycle.join(" -> ")}`;
      for (const member of cycle) errors.set(member, msg);
      return;
    }
    const f = parsed.get(name);
    if (!f) return;
    state.set(name, 1);
    stack.push(name);
    for (const dep of f.deps) visit(dep);
    stack.pop();
    state.set(name, 2);
    order.push(name);
  };
  for (const name of parsed.keys()) visit(name);

  const valid = new Map<string, CompiledFormula>();
  for (const name of order) {
    const f = parsed.get(name);
    if (f && !errors.has(name)) valid.set(name, f);
  }
  return { formulas: valid, order: order.filter((n) => valid.has(n)), errors };
}

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

interface Budget {
  steps: number;
}

function truthy(v: FormulaValue): boolean {
  if (v === null || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function equals(a: FormulaValue, b: FormulaValue): boolean {
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => equals(x, b[i]));
  }
  if (isDate(a)) return isDate(b) && a.ms === b.ms;
  if (isDuration(a)) return isDuration(b) && a.ms === b.ms;
  if (isDate(b) || isDuration(b)) return false;
  return a === b;
}

/** Returns null when either side is null (comparison is simply false). */
function compare(a: FormulaValue, b: FormulaValue): number | null {
  if (a === null || b === null) return null;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (isDate(a) && isDate(b)) return a.ms - b.ms;
  if (isDuration(a) && isDuration(b)) return a.ms - b.ms;
  return fail("TYPE", `Cannot compare ${describe(a)} with ${describe(b)}`);
}

function finite(n: number): number {
  if (!Number.isFinite(n)) fail("MATH", "Result is not a finite number");
  return n;
}

function capString(s: string): string {
  if (s.length > MAX_STRING_LENGTH) {
    fail("LIMIT", `String result exceeds ${MAX_STRING_LENGTH} characters`);
  }
  return s;
}

function toConcatPart(v: FormulaValue): string | null {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

function arithmetic(op: BinOp, a: FormulaValue, b: FormulaValue): FormulaValue {
  if (a === null || b === null) return null;
  switch (op) {
    case "+": {
      if (typeof a === "number" && typeof b === "number") return finite(a + b);
      if (typeof a === "string" || typeof b === "string") {
        const l = toConcatPart(a);
        const r = toConcatPart(b);
        if (l !== null && r !== null) return capString(l + r);
      }
      if (isDate(a) && isDuration(b)) return dateOf(finite(a.ms + b.ms));
      if (isDuration(a) && isDate(b)) return dateOf(finite(a.ms + b.ms));
      if (isDuration(a) && isDuration(b)) return durationOf(finite(a.ms + b.ms));
      break;
    }
    case "-": {
      if (typeof a === "number" && typeof b === "number") return finite(a - b);
      if (isDate(a) && isDate(b)) return durationOf(a.ms - b.ms);
      if (isDate(a) && isDuration(b)) return dateOf(finite(a.ms - b.ms));
      if (isDuration(a) && isDuration(b)) return durationOf(a.ms - b.ms);
      break;
    }
    case "*": {
      if (typeof a === "number" && typeof b === "number") return finite(a * b);
      if (isDuration(a) && typeof b === "number") return durationOf(finite(a.ms * b));
      if (typeof a === "number" && isDuration(b)) return durationOf(finite(a * b.ms));
      break;
    }
    case "/": {
      if (typeof b === "number" && b === 0) fail("DIV_ZERO", "Division by zero");
      if (isDuration(b) && b.ms === 0) fail("DIV_ZERO", "Division by zero");
      if (typeof a === "number" && typeof b === "number") return finite(a / b);
      if (isDuration(a) && typeof b === "number") return durationOf(finite(a.ms / b));
      if (isDuration(a) && isDuration(b)) return finite(a.ms / b.ms);
      break;
    }
    case "%": {
      if (typeof a === "number" && typeof b === "number") {
        if (b === 0) fail("DIV_ZERO", "Division by zero");
        return finite(a % b);
      }
      break;
    }
    default:
      break;
  }
  return fail("TYPE", `Cannot apply "${op}" to ${describe(a)} and ${describe(b)}`);
}

function member(v: FormulaValue, name: string): FormulaValue {
  if (v === null) return null;
  assertNotBlocked(name, 0);
  if (isDuration(v)) {
    switch (name) {
      case "days": return v.ms / MS_PER_DAY;
      case "hours": return v.ms / MS_PER_HOUR;
      case "minutes": return v.ms / MS_PER_MINUTE;
      case "seconds": return v.ms / MS_PER_SECOND;
      default: break;
    }
  } else if (isDate(v)) {
    const d = new Date(v.ms);
    switch (name) {
      case "year": return d.getUTCFullYear();
      case "month": return d.getUTCMonth() + 1;
      case "day": return d.getUTCDate();
      default: break;
    }
  } else if (typeof v === "string" || Array.isArray(v)) {
    if (name === "length") return v.length;
  }
  return fail("TYPE", `${describe(v)} has no member "${name}"`);
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

function formatDate(d: DateValue, pattern: string): string {
  if (pattern.length > 64) fail("LIMIT", "Date format pattern is too long");
  const dt = new Date(d.ms);
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const rest = pattern.slice(i);
    if (rest.startsWith("YYYY")) { out += pad(dt.getUTCFullYear(), 4); i += 4; }
    else if (rest.startsWith("MM")) { out += pad(dt.getUTCMonth() + 1, 2); i += 2; }
    else if (rest.startsWith("DD")) { out += pad(dt.getUTCDate(), 2); i += 2; }
    else if (rest.startsWith("HH")) { out += pad(dt.getUTCHours(), 2); i += 2; }
    else if (rest.startsWith("mm")) { out += pad(dt.getUTCMinutes(), 2); i += 2; }
    else if (rest.startsWith("ss")) { out += pad(dt.getUTCSeconds(), 2); i += 2; }
    else { out += pattern[i]; i++; }
  }
  return out;
}

// Linear, non-nested quantifiers only; input is length-capped before matching.
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function parseDateString(s: string): DateValue {
  if (s.length > 40 || !ISO_DATE_RE.test(s)) fail("TYPE", `Invalid date "${s.slice(0, 40)}"`);
  let iso = s.replace(" ", "T");
  if (iso.length > 10 && !/(?:Z|[+-]\d{2}:\d{2})$/.test(iso)) iso += "Z";
  if (iso.length === 10) iso += "T00:00:00Z";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) fail("TYPE", `Invalid date "${s}"`);
  return dateOf(ms);
}

function needNumber(v: FormulaValue, fn: string): number {
  if (typeof v !== "number") fail("TYPE", `${fn}() expects a number, got ${describe(v)}`);
  return v;
}
function needString(v: FormulaValue, fn: string): string {
  if (typeof v !== "string") fail("TYPE", `${fn}() expects a string, got ${describe(v)}`);
  return v;
}

function numericArgs(args: FormulaValue[], fn: string): number[] {
  const flat = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  if (flat.length === 0) fail("TYPE", `${fn}() needs at least one value`);
  return flat.map((v) => needNumber(v, fn));
}

/** Eager built-ins. `if` and `coalesce` are lazy and handled in the evaluator. */
function callBuiltin(name: string, args: FormulaValue[], q: QueryContext): FormulaValue {
  switch (name) {
    case "round": {
      const n = needNumber(args[0], name);
      const digits = args.length > 1 ? needNumber(args[1], name) : 0;
      if (!Number.isInteger(digits) || digits < 0 || digits > 15) {
        fail("TYPE", "round() digits must be an integer between 0 and 15");
      }
      const f = 10 ** digits;
      return finite(Math.round(n * f) / f);
    }
    case "floor": return Math.floor(needNumber(args[0], name));
    case "ceil": return Math.ceil(needNumber(args[0], name));
    case "abs": return Math.abs(needNumber(args[0], name));
    case "min": return Math.min(...numericArgs(args, name));
    case "max": return Math.max(...numericArgs(args, name));
    case "now": return dateOf(q.nowMs);
    case "today": return dateOf(q.todayMs);
    case "date": {
      if (args[0] === null) return null;
      if (isDate(args[0])) return args[0];
      return parseDateString(needString(args[0], name));
    }
    case "format": {
      const d = args[0];
      if (d === null) return null;
      if (!isDate(d)) fail("TYPE", `format() expects a date, got ${describe(d)}`);
      return formatDate(d, needString(args[1], name));
    }
    case "lower": return args[0] === null ? null : needString(args[0], name).toLowerCase();
    case "upper": return args[0] === null ? null : needString(args[0], name).toUpperCase();
    case "trim": return args[0] === null ? null : needString(args[0], name).trim();
    case "len":
    case "length": {
      const v = args[0];
      if (v === null) return 0;
      if (typeof v === "string" || Array.isArray(v)) return v.length;
      return fail("TYPE", `${name}() expects a string or list, got ${describe(v)}`);
    }
    case "contains": {
      const [hay, needle] = args;
      if (hay === null) return false;
      if (Array.isArray(hay)) return hay.some((x) => equals(x, needle));
      if (typeof hay === "string") return hay.includes(needString(needle, name));
      return fail("TYPE", `contains() expects a string or list, got ${describe(hay)}`);
    }
    case "startsWith":
      return args[0] === null ? false : needString(args[0], name).startsWith(needString(args[1], name));
    case "endsWith":
      return args[0] === null ? false : needString(args[0], name).endsWith(needString(args[1], name));
    case "join": {
      const list = args[0];
      if (list === null) return null;
      if (!Array.isArray(list)) fail("TYPE", `join() expects a list, got ${describe(list)}`);
      const sep = needString(args[1], name);
      const parts: string[] = [];
      let total = 0;
      for (const item of list) {
        const part = toConcatPart(item) ?? (item === null ? "" : null);
        if (part === null) fail("TYPE", "join() only supports primitive list items");
        total += part.length + sep.length;
        if (total > MAX_STRING_LENGTH) fail("LIMIT", `String result exceeds ${MAX_STRING_LENGTH} characters`);
        parts.push(part);
      }
      return parts.join(sep);
    }
    default:
      return fail("UNKNOWN_FUNCTION", `Unknown function "${name}"`);
  }
}

function lookupLinks(rc: RowContext, relation: string, field: string): FormulaValue {
  assertNotBlocked(relation, 0);
  const rollup = own(rc.row.links, relation) as LinkRollup | undefined;
  switch (field) {
    case "count": return rollup ? rollup.count : 0;
    case "ids": return rollup ? toFormulaValue(rollup.ids) : [];
    case "titles": return rollup ? toFormulaValue(rollup.titles) : [];
    default: return fail("TYPE", `links.${relation} has no "${field}" (use count, ids or titles)`);
  }
}

function resolveRef(path: string[], rc: RowContext): FormulaValue {
  const first = path[0];
  let value: FormulaValue;
  let rest: string[];
  if (NAMESPACES.has(first)) {
    const prop = path[1];
    if (prop === undefined) fail("PARSE", `Expected a property after "${first}."`);
    switch (first) {
      case "note":
        value = toFormulaValue(own(rc.row.note, prop));
        rest = path.slice(2);
        break;
      case "file":
        value = toFormulaValue(own(rc.row.file, prop));
        rest = path.slice(2);
        break;
      case "formula":
        value = evalFormula(prop, rc);
        rest = path.slice(2);
        break;
      default: {
        const field = path[2];
        if (field === undefined) fail("PARSE", `Expected links.${prop}.count, .ids or .titles`);
        value = lookupLinks(rc, prop, field);
        rest = path.slice(3);
      }
    }
  } else {
    value = toFormulaValue(own(rc.row.note, first));
    rest = path.slice(1);
  }
  for (const seg of rest) value = member(value, seg);
  return value;
}

function evalFormula(name: string, rc: RowContext): FormulaValue {
  const cached = rc.memo.get(name);
  if (cached !== undefined) {
    if (isCellError(cached)) fail("DEPENDENCY", cached.error);
    return cached;
  }
  const f = rc.compiled.formulas.get(name);
  if (!f) {
    const reason = rc.compiled.errors.get(name);
    return fail("UNKNOWN_FORMULA", reason ? `formula.${name} is invalid: ${reason}` : `Unknown formula "${name}"`);
  }
  if (rc.inProgress.has(name)) fail("CYCLE", `Circular reference at formula.${name}`);
  rc.inProgress.add(name);
  try {
    // Own budget: see the module header for why this is not shared with the caller.
    const result = run(f.ast, rc, { steps: 0 });
    rc.memo.set(name, result);
    return result;
  } catch (e) {
    if (e instanceof FormulaError && e.code !== "TIME_LIMIT") {
      rc.memo.set(name, { error: e.message });
    }
    throw e;
  } finally {
    rc.inProgress.delete(name);
  }
}

function step(budget: Budget, rc: RowContext): void {
  if (++budget.steps > MAX_EVAL_STEPS_PER_ROW) {
    fail("STEP_LIMIT", `Expression exceeded ${MAX_EVAL_STEPS_PER_ROW} evaluation steps`);
  }
  if ((budget.steps & 15) === 0 || rc.query.timedOut) rc.query.checkTime();
}

function run(node: Ast, rc: RowContext, budget: Budget): FormulaValue {
  step(budget, rc);
  switch (node.t) {
    case "num": return node.v;
    case "str": return node.v;
    case "bool": return node.v;
    case "null": return null;
    case "ref": return resolveRef(node.path, rc);
    case "un": {
      const v = run(node.a, rc, budget);
      if (node.op === "!") return !truthy(v);
      if (v === null) return null;
      if (typeof v === "number") return -v;
      if (isDuration(v)) return durationOf(-v.ms);
      return fail("TYPE", `Cannot negate ${describe(v)}`);
    }
    case "bin": {
      if (node.op === "&&") {
        const l = run(node.l, rc, budget);
        return truthy(l) ? truthy(run(node.r, rc, budget)) : false;
      }
      if (node.op === "||") {
        const l = run(node.l, rc, budget);
        return truthy(l) ? true : truthy(run(node.r, rc, budget));
      }
      const l = run(node.l, rc, budget);
      const r = run(node.r, rc, budget);
      switch (node.op) {
        case "==": return equals(l, r);
        case "!=": return !equals(l, r);
        case "<": { const c = compare(l, r); return c !== null && c < 0; }
        case "<=": { const c = compare(l, r); return c !== null && c <= 0; }
        case ">": { const c = compare(l, r); return c !== null && c > 0; }
        case ">=": { const c = compare(l, r); return c !== null && c >= 0; }
        default: return arithmetic(node.op, l, r);
      }
    }
    case "call":
      return runCall(node.name, node.args, rc, budget);
    case "method": {
      const recv = run(node.obj, rc, budget);
      const args = node.args.map((a) => run(a, rc, budget));
      return callBuiltin(node.name, [recv, ...args], rc.query);
    }
    case "member":
      return member(run(node.obj, rc, budget), node.name);
  }
}

function runCall(name: string, argNodes: Ast[], rc: RowContext, budget: Budget): FormulaValue {
  if (name === "if") {
    // Lazy: only the chosen branch is evaluated, so an error in the other is ignored.
    return truthy(run(argNodes[0], rc, budget))
      ? run(argNodes[1], rc, budget)
      : run(argNodes[2], rc, budget);
  }
  if (name === "coalesce") {
    for (const a of argNodes) {
      const v = run(a, rc, budget);
      if (v !== null) return v;
    }
    return null;
  }
  return callBuiltin(name, argNodes.map((a) => run(a, rc, budget)), rc.query);
}

/**
 * Evaluate a parsed expression for one row. Never throws: failures (type
 * errors, division by zero, budget exhaustion, ...) become `{ error }`.
 */
export function evaluateExpression(ast: Ast, rc: RowContext): CellValue {
  try {
    rc.query.checkTime();
    return run(ast, rc, { steps: 0 });
  } catch (e) {
    if (e instanceof FormulaError) return { error: e.message };
    // e.g. RangeError from the host; never leak internals or abort the query.
    return { error: "Evaluation failed" };
  }
}

/** Evaluate a named formula for one row (memoised, dependency-aware). */
export function evaluateFormula(name: string, rc: RowContext): CellValue {
  try {
    rc.query.checkTime();
    return evalFormula(name, rc);
  } catch (e) {
    if (e instanceof FormulaError) return { error: e.message };
    return { error: "Evaluation failed" };
  }
}

/** Parse + evaluate in one call. Prefer compiling once and reusing the AST. */
export function evaluateSource(src: string, rc: RowContext): CellValue {
  const parsed = parseExpression(src);
  return parsed.ok ? evaluateExpression(parsed.ast, rc) : { error: parsed.error };
}

// ---------------------------------------------------------------------------
// Filters (string expression | { and | or | not: [...] })
// ---------------------------------------------------------------------------

export type FilterSpec = string | { and: FilterSpec[] } | { or: FilterSpec[] } | { not: FilterSpec[] };

export type CompiledFilter =
  | { t: "expr"; source: string; ast: Ast }
  | { t: "and" | "or" | "not"; children: CompiledFilter[] };

export type FilterCompileResult =
  | { ok: true; filter: CompiledFilter }
  | { ok: false; error: string };

export function compileFilter(spec: unknown): FilterCompileResult {
  let nodes = 0;
  const build = (s: unknown, depth: number): CompiledFilter => {
    if (++nodes > MAX_FILTER_NODES) fail("LIMIT", `Filter exceeds ${MAX_FILTER_NODES} nodes`);
    if (depth > MAX_AST_DEPTH) fail("DEPTH", `Filter nesting exceeds ${MAX_AST_DEPTH} levels`);
    if (typeof s === "string") {
      const res = parseExpression(s);
      if (!res.ok) fail(res.code, res.error);
      return { t: "expr", source: s, ast: res.ast };
    }
    if (typeof s === "object" && s !== null && !Array.isArray(s)) {
      const keys = Object.keys(s);
      if (keys.length === 1 && (keys[0] === "and" || keys[0] === "or" || keys[0] === "not")) {
        const op = keys[0];
        const children = (s as Record<string, unknown>)[op];
        if (!Array.isArray(children)) fail("PARSE", `"${op}" must be a list of filters`);
        return { t: op, children: children.map((c) => build(c, depth + 1)) };
      }
    }
    return fail("PARSE", 'A filter must be an expression string or an object with a single "and", "or" or "not" list');
  };
  try {
    return { ok: true, filter: build(spec, 1) };
  } catch (e) {
    return { ok: false, error: e instanceof FormulaError ? e.message : "Invalid filter" };
  }
}

/** True when the row passes the filter. An erroring leaf counts as false (row excluded). */
export function evaluateFilter(filter: CompiledFilter, rc: RowContext): boolean {
  switch (filter.t) {
    case "expr": {
      const v = evaluateExpression(filter.ast, rc);
      return !isCellError(v) && truthy(v);
    }
    case "and": return filter.children.every((c) => evaluateFilter(c, rc));
    case "or": return filter.children.some((c) => evaluateFilter(c, rc));
    case "not": return !filter.children.some((c) => evaluateFilter(c, rc));
  }
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

export const SUMMARY_KINDS = [
  "Sum", "Average", "Min", "Max", "Count", "Filled", "Empty", "Unique", "Checked", "Unchecked",
] as const;
export type SummaryKind = (typeof SUMMARY_KINDS)[number];

function isEmptyValue(v: CellValue): boolean {
  return v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

function uniqueKey(v: FormulaValue): string {
  if (v === null) return "n:";
  if (Array.isArray(v)) return `l:[${v.map(uniqueKey).join(",")}]`;
  if (isDate(v)) return `d:${v.ms}`;
  if (isDuration(v)) return `u:${v.ms}`;
  return `${typeof v}:${String(v)}`;
}

/** Footer summary over a column of cell values. Error cells are ignored. */
export function summarize(kind: SummaryKind, cells: readonly CellValue[]): CellValue {
  const values = cells.filter((c): c is FormulaValue => !isCellError(c));
  switch (kind) {
    case "Count": return values.length;
    case "Filled": return values.filter((v) => !isEmptyValue(v)).length;
    case "Empty": return values.filter(isEmptyValue).length;
    case "Unique": return new Set(values.filter((v) => v !== null).map(uniqueKey)).size;
    case "Checked": return values.filter((v) => v === true).length;
    case "Unchecked": return values.filter((v) => v === false).length;
    case "Sum": {
      const nums = values.filter((v): v is number => typeof v === "number");
      return nums.length === 0 ? null : finiteOrError(nums.reduce((a, b) => a + b, 0));
    }
    case "Average": {
      const nums = values.filter((v): v is number => typeof v === "number");
      return nums.length === 0 ? null : finiteOrError(nums.reduce((a, b) => a + b, 0) / nums.length);
    }
    case "Min":
    case "Max": {
      const nums = values.filter((v): v is number => typeof v === "number");
      if (nums.length > 0) {
        return kind === "Min" ? nums.reduce((a, b) => Math.min(a, b)) : nums.reduce((a, b) => Math.max(a, b));
      }
      const dates = values.filter(isDate);
      if (dates.length > 0) {
        const ms = dates.map((d) => d.ms);
        return dateOf(kind === "Min" ? ms.reduce((a, b) => Math.min(a, b)) : ms.reduce((a, b) => Math.max(a, b)));
      }
      return null;
    }
  }
}

function finiteOrError(n: number): CellValue {
  return Number.isFinite(n) ? n : { error: "Result is not a finite number" };
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

/** Plain-text rendering of a cell. Errors render as `#ERR` (message is for the tooltip). */
export function formatCell(v: CellValue): string {
  if (isCellError(v)) return "#ERR";
  if (v === null) return "";
  if (Array.isArray(v)) return v.map((x) => formatCell(x)).join(", ");
  if (isDate(v)) return new Date(v.ms).toISOString();
  if (isDuration(v)) return `${v.ms / MS_PER_DAY}d`;
  return String(v);
}
