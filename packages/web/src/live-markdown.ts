// A markdown cell drawn as in Obsidian's live preview. The cell is parsed whole by @lezer/markdown with its Table
// extension, and decorations draw the tree in place: classes on heading, quote and code lines, marks on emphasis, code
// and links, and replaces that hide the syntax. The rendered text and the source are one layout, so a click needs no
// mapping. Syntax shows only on caret lines: the lines the selection touches while the editor has focus. A press keeps
// the lines it started with until it is released and no second click follows, else a reveal would move text under the
// pointer. A table is one block widget of marked's HTML until the caret enters it. Block widgets must come from a state
// field.
import { Prec, StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import { parser, Table } from "@lezer/markdown";
import { renderMarkdown } from "./markdown.ts";

const markdown = parser.configure(Table);

const HEADINGS = [1, 2, 3, 4, 5, 6].map((level) => Decoration.line({ class: `md-h${level}` }));
const QUOTE = Decoration.line({ class: "md-quote" });
const CODE = Decoration.line({ class: "md-code" });
const MARKS: Readonly<Record<string, Decoration>> = {
  Emphasis: Decoration.mark({ class: "md-em" }),
  StrongEmphasis: Decoration.mark({ class: "md-strong" }),
  InlineCode: Decoration.mark({ class: "md-code-span" }),
};
const HIDE = Decoration.replace({});
const WEB = /^(https?:|mailto:)/i;
const MAC = /Mac/.test(navigator.platform);

/** Whether a press moves the caret. On macOS Ctrl+click opens the context menu, which takes the release. */
const selects = (event: MouseEvent): boolean => event.button === 0 && !(MAC && event.ctrlKey);

class Bullet extends WidgetType {
  toDOM(): HTMLElement {
    const bullet = document.createElement("span");
    bullet.className = "md-bullet";
    bullet.textContent = "•";
    return bullet;
  }
  // So a click on it places the caret, as on any text.
  override ignoreEvent(): boolean {
    return false;
  }
}

const BULLET = Decoration.replace({ widget: new Bullet() });

class TableWidget extends WidgetType {
  constructor(readonly source: string) {
    super();
  }
  override eq(other: TableWidget): boolean {
    return other.source === this.source;
  }
  toDOM(view: EditorView): HTMLElement {
    const block = document.createElement("div");
    block.className = "md-table";
    block.innerHTML = renderMarkdown(this.source);
    for (const link of block.querySelectorAll("a")) link.tabIndex = -1;
    block.addEventListener("mousedown", (event) => {
      event.preventDefault();
      if ((event.target as Element).closest("a") !== null || !selects(event)) return; // a link's own click opens it
      // A click right of a short row is on no row. The `|---|` line shows no row.
      const rows = [...block.querySelectorAll("tr")];
      const found = rows.findIndex((row) => row.getBoundingClientRect().bottom > event.clientY);
      const row = found === -1 ? rows.length - 1 : found;
      const { doc } = view.state;
      hold(view);
      view.dispatch({ selection: { anchor: doc.line(doc.lineAt(view.posAtDOM(block)).number + (row <= 0 ? 0 : row + 1)).from } });
      view.focus();
    });
    return block;
  }
}

/**
 * What draws `state`'s markdown with syntax shown on `caretLines`, counted from 1: line classes, marks, replaces that
 * hide syntax, a bullet for each `-`, `*` or `+`, and a block for each top-level table.
 * shortcut: parses the whole cell on every edit, move to an incremental Language if long cells lag.
 */
export function previewOf(state: EditorState, caretLines: ReadonlySet<number>): DecorationSet {
  const { doc } = state;
  const text = doc.toString();
  const ranges: Range<Decoration>[] = [];
  const quoted = new Set<number>();
  const numbers = (from: number, to: number): number[] => {
    const first = doc.lineAt(from).number;
    return Array.from({ length: doc.lineAt(to).number - first + 1 }, (_, i) => first + i);
  };
  const drawn = (from: number, to = from): boolean => numbers(from, to).every((n) => !caretLines.has(n));
  const hide = (from: number, to: number): void => {
    if (from < to && drawn(from, to)) ranges.push(HIDE.range(from, to));
  };
  const lines = (from: number, to: number, line: Decoration): void => {
    for (const n of numbers(from, to)) ranges.push(line.range(doc.line(n).from));
  };
  const space = (at: number): number => (text[at] === " " ? 1 : 0);
  // Tables in a list or quote, tables with a caret line and images show as typed, apart from a quote's `>`.
  const typed = (name: string, from: number, to: number, top: boolean): boolean =>
    name === "Image" || (name === "Table" && !(top && drawn(from, to)));
  let inTyped = 0;

  markdown.parse(text).iterate({
    enter: ({ name, from, to, node }) => {
      const top = node.parent?.name === "Document";
      if (name === "QuoteMark") return hide(from, to + space(to));
      if (typed(name, from, to, top)) inTyped++;
      if (inTyped > 0) return;
      const heading = /^ATXHeading(\d)$/.exec(name);
      const mark = MARKS[name];
      if (heading !== null) {
        lines(from, to, HEADINGS[Number(heading[1]) - 1]!);
        node.getChildren("HeaderMark").forEach((m, i) => hide(m.from, m.to + (i === 0 ? space(m.to) : 0)));
      } else if (mark !== undefined) {
        ranges.push(mark.range(from, to));
        for (const m of node.getChildren(name === "InlineCode" ? "CodeMark" : "EmphasisMark")) hide(m.from, m.to);
      } else if (name === "Link") {
        const [open, close, paren] = node.getChildren("LinkMark");
        if (paren === undefined || text.slice(paren.from, paren.to) !== "(") return; // a reference link or `[x]`
        const url = node.getChild("URL");
        const href = url === null ? "" : text.slice(url.from, url.to);
        if (WEB.test(href) && open!.to < close!.from && drawn(from, to)) {
          ranges.push(Decoration.mark({ class: "md-link", attributes: { "data-href": href } }).range(open!.to, close!.from));
        }
        hide(open!.from, open!.to);
        hide(close!.from, to);
      } else if (name === "ListMark") {
        if (node.parent?.parent?.name === "BulletList" && drawn(from)) ranges.push(BULLET.range(from, to));
      } else if (name === "Blockquote") {
        for (const n of numbers(from, to)) quoted.add(n);
      } else if (top && (name === "FencedCode" || name === "CodeBlock")) {
        lines(from, to, CODE);
        if (name === "FencedCode") {
          const [first, last] = [doc.lineAt(from), doc.lineAt(to)];
          hide(first.from, first.to);
          if (last.number > first.number && node.lastChild?.name === "CodeMark") hide(last.from, last.to);
        }
        return false;
      } else if (top && name === "Table") {
        const [first, last] = [doc.lineAt(from), doc.lineAt(to)];
        const widget = new TableWidget(text.slice(first.from, last.to));
        ranges.push(Decoration.replace({ widget, block: true }).range(first.from, last.to));
        return false;
      }
      return;
    },
    leave: ({ name, from, to, node }) => {
      if (typed(name, from, to, node.parent?.name === "Document")) inTyped--;
    },
  });
  for (const n of quoted) ranges.push(QUOTE.range(doc.line(n).from));
  return Decoration.set(ranges, true);
}

const focus = StateEffect.define<boolean>();
const press = StateEffect.define<boolean>();

interface Preview {
  readonly focused: boolean;
  readonly pressed: boolean;
  readonly caretLines: ReadonlySet<number>;
  readonly decorations: DecorationSet;
}

const NONE: ReadonlySet<number> = new Set();

function selectedLines(state: EditorState): ReadonlySet<number> {
  const lines = new Set<number>();
  for (const { from, to } of state.selection.ranges) {
    for (let n = state.doc.lineAt(from).number; n <= state.doc.lineAt(to).number; n++) lines.add(n);
  }
  return lines;
}

const same = (a: ReadonlySet<number>, b: ReadonlySet<number>): boolean => a.size === b.size && [...a].every((n) => b.has(n));

const preview = StateField.define<Preview>({
  create: (state) => ({ focused: false, pressed: false, caretLines: NONE, decorations: previewOf(state, NONE) }),
  update(value, tr) {
    let { focused, pressed } = value;
    for (const effect of tr.effects) {
      if (effect.is(focus)) focused = effect.value;
      if (effect.is(press)) pressed = effect.value;
    }
    const caretLines = !focused ? NONE : pressed ? value.caretLines : selectedLines(tr.state);
    if (tr.docChanged || !same(caretLines, value.caretLines)) return { focused, pressed, caretLines, decorations: previewOf(tr.state, caretLines) };
    return focused === value.focused && pressed === value.pressed ? value : { ...value, focused, pressed };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

// How long a release waits for the next press of a double click, as on Windows and macOS by default.
// shortcut: a slower double click selects moved text, as browsers hide the OS's time. Reuse the first press's lines then.
const CLICK_MS = 500;

let held: { readonly view: EditorView; readonly done: AbortController } | undefined;

/**
 * Keeps the caret lines of `view` as they are while the button is down anywhere in the page, then until a key or input,
 * or until CLICK_MS pass with no new press. So each press of a double or triple click lands on the text the first saw.
 */
function hold(view: EditorView): void {
  if (held?.view === view) held.done.abort();
  else {
    release();
    view.dispatch({ effects: press.of(true) });
  }
  const done = new AbortController();
  const { signal } = done;
  held = { view, done };
  // The context menu or a switch to another window can take the release.
  for (const type of ["dragend", "contextmenu", "blur"]) addEventListener(type, release, { signal });
  addEventListener("mouseup", () => {
    setTimeout(() => {
      if (!signal.aborted) release();
    }, CLICK_MS);
    // Before the key or the text goes in, as text typed into a drawn table would land beside it.
    for (const type of ["keydown", "beforeinput"]) addEventListener(type, release, { signal, capture: true });
  }, { signal, once: true });
}

function release(): void {
  if (held === undefined) return;
  const { view, done } = held;
  held = undefined;
  done.abort();
  view.dispatch({ effects: press.of(false) });
}

/** Puts the caret on a drawn table's first line, or going up its last, where the arrow key would pass over the table. */
const intoTable = (forward: boolean) => (view: EditorView): boolean => {
  const { main } = view.state.selection;
  const passed = view.moveVertically(main, forward).head;
  let anchor = -1;
  view.state.field(preview).decorations.between(Math.min(main.head, passed), Math.max(main.head, passed), (from, to, { spec }) => {
    if (spec.block !== true) return;
    if (forward && from > main.head) {
      anchor = from;
      return false;
    }
    if (!forward && to < main.head) anchor = view.state.doc.lineAt(to).from;
    return;
  });
  if (anchor === -1) return false;
  view.dispatch({ selection: { anchor }, scrollIntoView: true });
  return true;
};

export const livePreview: Extension = [
  preview,
  // Not focusChangeEffect: CodeMirror drops that transaction if another comes first, as when a new cell's editor is set up.
  ViewPlugin.define(() => ({
    update: ({ view, state }) => {
      if (view.hasFocus !== state.field(preview).focused) queueMicrotask(() => view.dispatch({ effects: focus.of(view.hasFocus) }));
    },
  })),
  EditorView.domEventHandlers({
    mousedown(event, view) {
      const link = (event.target as Element).closest(".md-link");
      const plain = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
      if (link !== null && plain) {
        window.open(link.getAttribute("data-href")!, "_blank", "noreferrer");
        event.preventDefault();
        return true;
      }
      if (selects(event)) hold(view);
      return false;
    },
  }),
  Prec.high(keymap.of([{ key: "ArrowDown", run: intoTable(true) }, { key: "ArrowUp", run: intoTable(false) }])),
];
