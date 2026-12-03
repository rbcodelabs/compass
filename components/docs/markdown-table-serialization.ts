/**
 * markdown-table-serialization — a table extension that makes GFM tables
 * survive a save cycle intact and render with scroll-edge affordances.
 *
 * Docs are stored as markdown and rewritten from the editor's document on every
 * save, so the serializer is the storage format. `tiptap-markdown@0.9.0` ships a
 * table serializer, but it loses information in three ways:
 *
 *   1. It writes cell content verbatim, never escaping `|`. A cell containing a
 *      literal pipe (`string | null`) is emitted unescaped, re-parses as an
 *      extra column, and the overflow column is then dropped — silent, partial,
 *      irreversible content loss.
 *   2. It always writes a `---` delimiter row, discarding the column alignment
 *      that was parsed in from `:---` / `---:` / `:---:`.
 *   3. With `html: false`, `<br>` line breaks inside GFM pipe table cells are
 *      parsed as literal `<br>` text instead of hard breaks.
 *
 * All three are fixed here, scoped strictly to tables:
 *
 *   - Escaping and hard-break normalization are applied to each cell's rendered
 *     markdown rather than to the text node (so inline `code` spans with pipes
 *     are covered, and text outside tables is untouched).
 *   - A `markdown-it` core rule converts `<br>` / `<br/>` / `<br />` inside
 *     table-cell `text` tokens to `hardbreak` tokens while leaving inline code
 *     (`code_inline`) and all prose outside tables untouched, keeping
 *     `html: false` intact.
 *   - A lightweight NodeView wrapper around TipTap's `TableView` places every
 *     `.tableWrapper` inside a `.doc-table-frame` that tracks horizontal scroll
 *     edges (`data-scroll-left` / `data-scroll-right`) for edge shadows without
 *     altering native TipTap table editing.
 */

import { Node as PMNode, Fragment } from "@tiptap/pm/model";
import type { ViewMutationRecord } from "@tiptap/pm/view";
import { getHTMLFromFragment } from "@tiptap/react";
import { Table } from "@tiptap/extension-table";

/** The subset of markdown-it used by our table `<br>` parse rule (markdown-it is not a direct dep). */
interface MdToken {
  type: string;
  tag: string;
  nesting: number;
  content: string;
  children: MdToken[] | null;
}

interface MdState {
  tokens: MdToken[];
  Token: new (type: string, tag: string, nesting: number) => MdToken;
}

interface MarkdownItLike {
  core: {
    ruler: {
      push(name: string, fn: (state: MdState) => void): void;
    };
  };
}

const GFM_TABLE_BR_RULE = "gfm_table_br";
const BR_TAG_RE = /<br\s*\/?>/gi;
const installedMarkdownIt = new WeakSet<object>();

/**
 * Convert `<br>` / `<br/>` / `<br />` inside table-cell text tokens into
 * markdown-it `hardbreak` tokens while keeping `html: false` everywhere.
 *
 * `code_inline` tokens are skipped because only `text` tokens are inspected,
 * so `` `<br>` `` inside a cell stays literal code text.
 */
function installTableBreakRule(md: MarkdownItLike): void {
  if (installedMarkdownIt.has(md)) return;
  installedMarkdownIt.add(md);

  md.core.ruler.push(GFM_TABLE_BR_RULE, (state) => {
    let cellDepth = 0;
    for (const token of state.tokens) {
      if (token.type === "td_open" || token.type === "th_open") {
        cellDepth += 1;
        continue;
      }
      if (token.type === "td_close" || token.type === "th_close") {
        cellDepth = Math.max(0, cellDepth - 1);
        continue;
      }
      if (cellDepth === 0 || token.type !== "inline" || !token.children) continue;

      let changed = false;
      const nextChildren: MdToken[] = [];
      for (const child of token.children) {
        if (child.type !== "text" || !BR_TAG_RE.test(child.content)) {
          BR_TAG_RE.lastIndex = 0;
          nextChildren.push(child);
          continue;
        }
        BR_TAG_RE.lastIndex = 0;
        changed = true;
        const parts = child.content.split(BR_TAG_RE);
        parts.forEach((part, index) => {
          if (part.length > 0) {
            const textToken = new state.Token("text", "", 0);
            textToken.content = part;
            nextChildren.push(textToken);
          }
          if (index < parts.length - 1) {
            nextChildren.push(new state.Token("hardbreak", "br", 0));
          }
        });
      }
      if (changed) {
        token.children = nextChildren;
      }
    }
  });
}

/** Pure helper: whether a horizontally scrollable table has hidden content to its left or right. */
export function computeTableScrollEdges(
  scrollLeft: number,
  clientWidth: number,
  scrollWidth: number,
  threshold = 1
): { left: boolean; right: boolean } {
  if (scrollWidth <= clientWidth + threshold) {
    return { left: false, right: false };
  }
  return {
    left: scrollLeft > threshold,
    right: scrollLeft + clientWidth < scrollWidth - threshold,
  };
}

/**
 * The subset of tiptap-markdown's MarkdownSerializerState we rely on. It
 * extends prosemirror-markdown's state with `inTable`, which it sets while
 * serializing a table (hard breaks render differently inside one).
 */
interface TableAwareSerializerState {
  inTable: boolean;
  out: string;
  nodes?: Record<
    string,
    (state: TableAwareSerializerState, node: PMNode, parent: PMNode, index: number) => void
  >;
  /**
   * Pending whitespace-trim bookkeeping. tiptap-markdown records absolute
   * offsets into `out` when a mark that expels enclosing whitespace (bold,
   * italic) opens and closes, then applies the trim after the *next* node
   * renders. Rewriting `out` underneath those offsets corrupts the trim, so
   * anything that edits `out` in place has to keep them in sync.
   */
  inlines: { start?: number; end?: number }[];
  write(content?: string): void;
  ensureNewLine(): void;
  closeBlock(node: PMNode): void;
  renderInline(node: PMNode): void;
}

type CellAlignment = "left" | "center" | "right" | null;

const ALIGNMENT_DELIMITERS: Record<Exclude<CellAlignment, null>, string> = {
  left: ":---",
  center: ":---:",
  right: "---:",
};

function childNodes(node: PMNode | undefined): PMNode[] {
  return (node?.content as unknown as { content?: PMNode[] })?.content ?? [];
}

function hasSpan(node: PMNode): boolean {
  return node.attrs.colspan > 1 || node.attrs.rowspan > 1;
}

/**
 * Whether the table can be expressed as a GFM pipe table at all. Mirrors
 * tiptap-markdown's own check: a single header row, no merged cells, one block
 * per cell. Merged cells can only reach a doc through an HTML paste.
 */
function isMarkdownSerializable(node: PMNode): boolean {
  const rows = childNodes(node);
  const [firstRow, ...bodyRows] = rows;
  if (
    childNodes(firstRow).some(
      (cell) => cell.type.name !== "tableHeader" || hasSpan(cell) || cell.childCount > 1
    )
  ) {
    return false;
  }
  return !bodyRows.some((row) =>
    childNodes(row).some(
      (cell) => cell.type.name === "tableHeader" || hasSpan(cell) || cell.childCount > 1
    )
  );
}

function normalizeAlignment(value: unknown): CellAlignment {
  return value === "left" || value === "center" || value === "right" ? value : null;
}

/**
 * Per-column alignment, taken from the first cell in each column that declares
 * one. Alignment is a property of the column in markdown, but the parser copies
 * it onto every cell, so any row is a valid source.
 */
function columnAlignments(node: PMNode): CellAlignment[] {
  const rows = childNodes(node);
  const columnCount = rows.reduce((max, row) => Math.max(max, childNodes(row).length), 0);
  const alignments: CellAlignment[] = Array.from({ length: columnCount }, () => null);
  for (const row of rows) {
    childNodes(row).forEach((cell, index) => {
      if (!alignments[index]) alignments[index] = normalizeAlignment(cell.attrs.align);
    });
  }
  return alignments;
}

/**
 * Render one cell, escaping every `|` it produced and normalizing any raw line
 * break (`\\\n`, `  \n`, or `\n`) into `<br>` so a GFM pipe-table row can never
 * be split onto a second line.
 *
 * Tracks exact character-offset mapping so `state.inlines` trim bookkeeping
 * stays aligned when replacements change the slice length.
 */
function renderCellForGfm(state: TableAwareSerializerState, cell: PMNode): void {
  const start = state.out.length;
  state.renderInline(cell);
  const rendered = state.out.slice(start);
  if (!rendered.includes("|") && !rendered.includes("\n") && !rendered.includes("\r")) {
    return;
  }

  // Build the transformed string and a map from each old index (0..rendered.length)
  // to its new index so pending inline-trim offsets remain exact.
  const indexMap = new Array<number>(rendered.length + 1);
  let out = "";
  let i = 0;
  while (i < rendered.length) {
    indexMap[i] = out.length;
    const ch = rendered[i];
    if (ch === "|") {
      out += "\\|";
      i += 1;
      continue;
    }
    if (ch === "\\" && (rendered[i + 1] === "\n" || (rendered[i + 1] === "\r" && rendered[i + 2] === "\n"))) {
      const step = rendered[i + 1] === "\r" ? 3 : 2;
      for (let k = 1; k < step; k += 1) indexMap[i + k] = out.length;
      out += "<br>";
      i += step;
      continue;
    }
    if (ch === "\r" && rendered[i + 1] === "\n") {
      indexMap[i + 1] = out.length;
      out += "<br>";
      i += 2;
      continue;
    }
    if (ch === "\n") {
      out += "<br>";
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  indexMap[rendered.length] = out.length;

  state.out = state.out.slice(0, start) + out;

  const shift = (offset: number): number => {
    if (offset <= start) return offset;
    const rel = offset - start;
    if (rel <= rendered.length) return start + indexMap[rel];
    return offset + (out.length - rendered.length);
  };

  for (const inline of state.inlines) {
    if (typeof inline.start === "number") inline.start = shift(inline.start);
    if (typeof inline.end === "number") inline.end = shift(inline.end);
  }
}

/**
 * Table extension that escapes pipes, preserves column alignment, round-trips
 * `<br>` hard breaks in cells, and wraps `.tableWrapper` in `.doc-table-frame`
 * for breakout width and horizontal scroll-edge shadows.
 */
export const MarkdownAlignedTable = Table.extend({
  addNodeView() {
    const parentRenderer = this.parent?.();
    return (props) => {
      const inner = parentRenderer ? parentRenderer(props) : null;

      const frame = document.createElement("div");
      frame.className = "doc-table-frame";

      let wrapper: HTMLElement;
      let contentDOM: HTMLElement;
      if (inner && inner.dom instanceof HTMLElement && inner.contentDOM instanceof HTMLElement) {
        wrapper = inner.dom;
        contentDOM = inner.contentDOM;
        frame.appendChild(wrapper);
      } else {
        wrapper = document.createElement("div");
        wrapper.className = "tableWrapper";
        const table = document.createElement("table");
        const tbody = document.createElement("tbody");
        table.appendChild(tbody);
        wrapper.appendChild(table);
        frame.appendChild(wrapper);
        contentDOM = tbody;
      }

      const syncScrollEdges = () => {
        const { left, right } = computeTableScrollEdges(
          wrapper.scrollLeft,
          wrapper.clientWidth,
          wrapper.scrollWidth
        );
        if (left) {
          frame.setAttribute("data-scroll-left", "true");
        } else {
          frame.removeAttribute("data-scroll-left");
        }
        if (right) {
          frame.setAttribute("data-scroll-right", "true");
        } else {
          frame.removeAttribute("data-scroll-right");
        }
      };

      let rafId: number | null = null;
      const scheduleSync = () => {
        if (typeof window === "undefined") return;
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          syncScrollEdges();
        });
      };

      wrapper.addEventListener("scroll", syncScrollEdges, { passive: true });
      const tableEl = wrapper.querySelector("table");
      let ro: ResizeObserver | null = null;
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(syncScrollEdges);
        ro.observe(wrapper);
        if (tableEl) ro.observe(tableEl);
      }
      scheduleSync();

      return {
        dom: frame,
        contentDOM,
        update(updatedNode, decorations, innerDecorations) {
          if (inner?.update) {
            const ok = inner.update(updatedNode, decorations, innerDecorations);
            if (!ok) return false;
          } else if (updatedNode.type !== props.node.type) {
            return false;
          }
          scheduleSync();
          return true;
        },
        ignoreMutation(mutation: ViewMutationRecord) {
          if (
            mutation.type === "attributes" &&
            (mutation.target === frame || mutation.target === wrapper)
          ) {
            return true;
          }
          return inner?.ignoreMutation ? inner.ignoreMutation(mutation) : false;
        },
        destroy() {
          wrapper.removeEventListener("scroll", syncScrollEdges);
          ro?.disconnect();
          if (rafId !== null && typeof window !== "undefined") {
            window.cancelAnimationFrame(rafId);
          }
          inner?.destroy?.();
        },
      };
    };
  },

  addStorage() {
    return {
      markdown: {
        serialize(
          this: { editor: { storage: { markdown: { options: { html: boolean } } } } },
          state: TableAwareSerializerState,
          node: PMNode
        ) {
          if (!isMarkdownSerializable(node)) {
            // Parity with tiptap-markdown's HTMLNode fallback, which is what
            // handled this case before the override. The editor pins
            // `html: false` (see doc-editor-extensions), so in practice this is
            // always the warn-and-placeholder branch; the html branch omits
            // upstream's cosmetic block reflow, which only affects whitespace.
            if (this.editor.storage.markdown.options.html) {
              state.write(getHTMLFromFragment(Fragment.from(node), node.type.schema));
            } else {
              console.warn(
                `Tiptap Markdown: "${node.type.name}" node is only available in html mode`
              );
              state.write(`[${node.type.name}]`);
            }
            if (node.isBlock) state.closeBlock(node);
            return;
          }

          const alignments = columnAlignments(node);
          const prevHardBreak = state.nodes?.hardBreak;
          state.inTable = true;
          // With `html: false`, tiptap-markdown's built-in hardBreak serializer
          // rejects `inTable` breaks with a warning and emits nothing. Emit
          // `<br>` directly while serializing this table and restore afterward.
          if (state.nodes) {
            state.nodes.hardBreak = (s, hbNode, parent, index) => {
              for (let i = index + 1; i < parent.childCount; i += 1) {
                if (parent.child(i).type !== hbNode.type) {
                  s.write("<br>");
                  return;
                }
              }
            };
          }
          try {
            node.forEach((row, _offset, rowIndex) => {
              state.write("| ");
              row.forEach((cell, _cellOffset, cellIndex) => {
                if (cellIndex) state.write(" | ");
                const cellContent = cell.firstChild;
                if (cellContent && cellContent.textContent.trim()) {
                  renderCellForGfm(state, cellContent);
                }
              });
              state.write(" |");
              state.ensureNewLine();
              if (!rowIndex) {
                const delimiterRow = Array.from({ length: row.childCount })
                  .map((_unused, columnIndex) => {
                    const alignment = alignments[columnIndex];
                    return alignment ? ALIGNMENT_DELIMITERS[alignment] : "---";
                  })
                  .join(" | ");
                state.write(`| ${delimiterRow} |`);
                state.ensureNewLine();
              }
            });
            state.closeBlock(node);
          } finally {
            if (state.nodes && prevHardBreak) {
              state.nodes.hardBreak = prevHardBreak;
            }
            state.inTable = false;
          }
        },
        parse: {
          setup(markdownit: MarkdownItLike) {
            installTableBreakRule(markdownit);
          },
        },
      },
    };
  },
});
