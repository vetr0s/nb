// A markdown cell drawn as in Obsidian's live preview, and at rest as marked's HTML looked. The cell is parsed whole by
// @lezer/markdown with its Table, TaskList and Strikethrough extensions, and decorations draw the tree in place: classes
// on lines, marks on inline parts, and replaces that hide the syntax. The rendered text and the source are one layout,
// so a click needs no mapping. Syntax shows only on caret lines: the lines the selection touches while the editor has
// focus. A press keeps the lines it started with until it is released and no second click follows, else a reveal would
// move text under the pointer.
//
// To look as marked's HTML did, a list line is a CSS list item, so the browser draws its marker and its hanging indent.
// A paragraph's lines join into one, as HTML joins them. A blank line shrinks to the gap between the blocks around it,
// and blocks with no blank line between them get that gap as padding. CodeMirror measures each line, so a gap is never
// a margin. A table is one block widget of marked's HTML until the caret enters it. Block widgets and replaced line
// breaks must come from a state field.
import { Prec, StateEffect, StateField, type EditorState, type Extension, type Line, type Range, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import { parser, Strikethrough, Table, TaskList } from "@lezer/markdown";
import { renderMarkdown } from "./markdown.ts";

// marked reads raw HTML as text. A `<script>` line still ends lezer's paragraph, so paragraphs on adjacent lines join.
const markdown = parser.configure([Table, TaskList, Strikethrough, { remove: ["HTMLBlock", "HTMLTag"] }]);

type Node = ReturnType<typeof markdown.parse>["topNode"];

/** Each inline part that is drawn: its mark, and the name of the nodes that are its delimiters. */
const MARKS: Readonly<Record<string, readonly [Decoration, string]>> = {
  Emphasis: [Decoration.mark({ class: "md-em" }), "EmphasisMark"],
  StrongEmphasis: [Decoration.mark({ class: "md-strong" }), "EmphasisMark"],
  InlineCode: [Decoration.mark({ class: "md-code-span" }), "CodeMark"],
  Strikethrough: [Decoration.mark({ class: "md-del" }), "StrikethroughMark"],
};
const HIDE = Decoration.replace({});
const WEB = /^(https?:|mailto:)/i;
const MAC = /Mac/.test(navigator.platform);
const BULLETS = ["md-disc", "md-circle", "md-square"];
/** Blocks whose gap goes on the block beside them: a code block's padding has its background, and the others take no class. */
const UNPADDED = /^(FencedCode|CodeBlock|Table|HorizontalRule)$/;

/** Whether a press moves the caret. On macOS Ctrl+click opens the context menu, which takes the release. */
const selects = (event: MouseEvent): boolean => event.button === 0 && !(MAC && event.ctrlKey);

/** A task's box, where the bullet would be. */
class TaskBox extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  toDOM(): HTMLElement {
    const box = document.createElement("span");
    box.className = this.checked ? "md-box md-checked" : "md-box";
    return box;
  }
  // So a click on it places the caret, as on any text.
  override ignoreEvent(): boolean {
    return false;
  }
}

/** The space that a line break inside a paragraph is in HTML. */
class SoftBreak extends WidgetType {
  toDOM(): HTMLElement {
    const space = document.createElement("span");
    space.textContent = " ";
    return space;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

const BOXES = [false, true].map((checked) => Decoration.replace({ widget: new TaskBox(checked) }));
const SOFT_BREAK = Decoration.replace({ widget: new SoftBreak() });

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

/** How many of `node` and the nodes around it have a name that `names` matches. */
function depth(node: Node | null, names: RegExp): number {
  let found = 0;
  for (let at = node; at !== null; at = at.parent) if (names.test(at.name)) found++;
  return found;
}

/**
 * What draws `state`'s markdown with syntax shown on `caretLines`, counted from 1: line classes, marks, replaces that
 * hide syntax or join a paragraph's lines, a box for each task, and a block for each top-level table.
 * shortcut: parses the whole cell on every edit, move to an incremental Language if long cells lag.
 */
export function previewOf(state: EditorState, caretLines: ReadonlySet<number>): DecorationSet {
  const { doc } = state;
  const text = doc.toString();
  const ranges: Range<Decoration>[] = [];
  const classes = new Map<number, string[]>();
  const styles = new Map<number, string>();
  const quoted = new Set<number>();
  const code = new Set<number>();
  const hardBreaks = new Set<number>();
  // The first and last line of each paragraph, joined with a paragraph on the line above it.
  const paragraphs: [number, number][] = [];
  const lineOf = (at: number): number => doc.lineAt(at).number;
  const numbers = (from: number, to: number): number[] => {
    const first = lineOf(from);
    return Array.from({ length: lineOf(to) - first + 1 }, (_, i) => first + i);
  };
  const drawn = (from: number, to = from): boolean => numbers(from, to).every((n) => !caretLines.has(n));
  const hide = (from: number, to: number): void => {
    if (from < to && drawn(from, to)) ranges.push(HIDE.range(from, to));
  };
  const add = (n: number, name: string): void => void classes.set(n, [...(classes.get(n) ?? []), name]);
  const lines = (from: number, to: number, name: string): void => numbers(from, to).forEach((n) => add(n, name));
  const space = (at: number): number => (text[at] === " " ? 1 : 0);
  const afterQuotes = (line: Line): number => line.from + /^(?:[ \t]*>[ ]?)*/.exec(line.text)![0].length;
  const listLine = (n: number, node: Node, style = ""): void => {
    add(n, "md-list");
    styles.set(n, `--depth: ${depth(node, /^ListItem$/)}${style}`);
  };
  // Tables in a list or quote, tables with a caret line and images show as typed, apart from a quote's `>`.
  const typed = (name: string, from: number, to: number, top: boolean): boolean =>
    name === "Image" || (name === "Table" && !(top && drawn(from, to)));
  let inTyped = 0;

  const tree = markdown.parse(text);
  tree.iterate({
    enter: ({ name, from, to, node }) => {
      const top = node.parent?.name === "Document";
      if (name === "QuoteMark") return hide(from, to + space(to));
      if (name === "FencedCode" || name === "CodeBlock") numbers(from, to).forEach((n) => code.add(n));
      if (typed(name, from, to, top)) inTyped++;
      if (inTyped > 0) return;
      const heading = /^ATXHeading(\d)$/.exec(name);
      const mark = MARKS[name];
      if (heading !== null) {
        lines(from, to, `md-h${heading[1]}`);
        node.getChildren("HeaderMark").forEach((m, i) => hide(m.from, m.to + (i === 0 ? space(m.to) : 0)));
      } else if (mark !== undefined) {
        ranges.push(mark[0].range(from, to));
        for (const m of node.getChildren(mark[1])) hide(m.from, m.to);
      } else if (name === "Paragraph" || name === "Task") {
        const [first, last] = [lineOf(from), lineOf(to)];
        const previous = node.prevSibling;
        if (previous?.name === "Paragraph" && lineOf(previous.to) + 1 === first) paragraphs.at(-1)![1] = last;
        else paragraphs.push([first, last]);
        // The line of a list item's marker is drawn with the marker. The others lose their indent, as in HTML.
        const item = node.parent?.name === "ListItem" ? lineOf(node.parent.from) : 0;
        for (let n = first; n <= last; n++) {
          if (n === item || caretLines.has(n)) continue;
          const line = doc.line(n);
          let start = n === first ? from : afterQuotes(line);
          while (text[start] === " " || text[start] === "\t") start++;
          hide(afterQuotes(line), start);
          if (node.parent?.name === "ListItem") listLine(n, node);
        }
      } else if (name === "ListMark") {
        if (!drawn(from)) return;
        const n = lineOf(from);
        const item = node.parent!;
        const list = item.parent!;
        hide(afterQuotes(doc.line(n)), to + space(to));
        if (item.getChild("Task") !== null) listLine(n, node);
        else if (list.name === "BulletList") {
          listLine(n, node);
          add(n, BULLETS[Math.min(depth(list.parent, /^(BulletList|OrderedList)$/), 2)]!);
        } else {
          // marked numbers on from the first item, whatever the others say.
          const first = list.getChild("ListItem")!.getChild("ListMark")!;
          const index = list.getChildren("ListItem").findIndex((other) => other.from === item.from);
          listLine(n, node, `; counter-set: list-item ${Number.parseInt(text.slice(first.from, first.to), 10) + index}`);
          add(n, "md-decimal");
        }
      } else if (name === "TaskMarker") {
        if (drawn(from)) ranges.push(BOXES[Number(/x/i.test(text[from + 1]!))]!.range(from, to));
      } else if (name === "HardBreak") {
        hardBreaks.add(lineOf(from));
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
      } else if (name === "Blockquote") {
        for (const n of numbers(from, to)) quoted.add(n);
      } else if (top && (name === "FencedCode" || name === "CodeBlock")) {
        const [first, last] = [doc.lineAt(from), doc.lineAt(to)];
        lines(from, to, "md-code");
        add(first.number, "md-code-first");
        add(last.number, "md-code-last");
        // A drawn fence shows no text, and its line is the block's padding.
        const fence = (line: Line): void => {
          if (!drawn(line.from)) return;
          hide(line.from, line.to);
          add(line.number, "md-blank");
        };
        if (name === "FencedCode") fence(first);
        if (name === "FencedCode" && last.number > first.number && node.lastChild?.name === "CodeMark") fence(last);
        return false;
      } else if (top && name === "HorizontalRule") {
        const line = doc.lineAt(from);
        if (drawn(from)) {
          hide(line.from, line.to);
          add(line.number, "md-hr");
          add(line.number, "md-blank");
        }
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
  for (const n of quoted) add(n, "md-quote");

  // Lines that join the line above them, so their own line classes would go on that one.
  const joined = new Set<number>();
  for (const [first, last] of paragraphs) {
    for (let n = first; n < last; n++) {
      if (caretLines.has(n) || caretLines.has(n + 1) || hardBreaks.has(n)) continue;
      ranges.push(SOFT_BREAK.range(doc.line(n).to, doc.line(n + 1).from));
      joined.add(n + 1);
    }
  }
  gaps(tree.topNode, doc, code, (n) => {
    while (joined.has(n)) n--;
    return n;
  }).forEach((names, n) => names.forEach((name) => add(n, name)));

  for (const [n, names] of classes) {
    if (joined.has(n) || caretLines.has(n) && names.includes("md-blank")) continue;
    const style = styles.get(n);
    ranges.push(Decoration.line({ class: names.join(" "), ...(style === undefined ? {} : { attributes: { style } }) }).range(doc.line(n).from));
  }
  return Decoration.set(ranges, true);
}

/**
 * The classes by line that space a cell's blocks as marked's HTML did: 8px apart, 20px around a heading or rule.
 * `visual` gives the line that a line is drawn as part of.
 */
function gaps(document: Node, doc: Text, code: ReadonlySet<number>, visual: (n: number) => number): Map<number, string[]> {
  const found = new Map<number, string[]>();
  const add = (n: number, name: string): void => void found.set(n, [...(found.get(n) ?? []), name]);
  const blocks: { name: string; first: number; last: number }[] = [];
  for (let node = document.firstChild; node !== null; node = node.nextSibling) {
    const [first, last] = [doc.lineAt(node.from).number, doc.lineAt(node.to).number];
    const previous = blocks.at(-1);
    if (previous?.name === "Paragraph" && node.name === "Paragraph" && previous.last + 1 === first) previous.last = last;
    else blocks.push({ name: node.name, first, last });
  }
  if (blocks.length === 0) return found;
  const wide = (above: { name: string }, below: { name: string }): string =>
    /^(ATXHeading\d|HorizontalRule)$/.test(below.name) || above.name === "HorizontalRule" ? "-wide" : "";
  const blank = (n: number): boolean => !code.has(n) && /^\s*$/.test(doc.line(n).text);
  for (let n = 1; n <= doc.lines; n++) {
    if (!blank(n)) continue;
    const start = n;
    while (n < doc.lines && blank(n + 1)) n++;
    const below = blocks.findIndex((block) => block.first > n);
    const above = blocks[(below === -1 ? blocks.length : below) - 1];
    // Inside a block, such as between a loose list's items, it is a paragraph's 8px.
    const gap = above === undefined ? "" : above.last > n ? "md-gap-above" : below === -1 ? "" : `md-gap-above${wide(above, blocks[below]!)}`;
    for (let m = start; m <= n; m++) add(m, "md-blank");
    if (gap !== "") add(start, gap);
  }
  for (let i = 1; i < blocks.length; i++) {
    const [above, below] = [blocks[i - 1]!, blocks[i]!];
    if (below.first !== above.last + 1) continue;
    if (!UNPADDED.test(below.name)) add(below.first, `md-gap-above${wide(above, below)}`);
    else if (!UNPADDED.test(above.name)) add(visual(above.last), `md-gap-below${wide(above, below)}`);
  }
  return found;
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

/**
 * Puts the caret at the start of the first line that the arrow key would pass over or land in that is a drawn table or
 * shrunk to a gap, so going up it is a table's last line. A gap is shorter than the step CodeMirror takes.
 */
const ontoHidden = (forward: boolean) => (view: EditorView): boolean => {
  const { doc, selection } = view.state;
  const step = forward ? 1 : -1;
  const last = doc.lineAt(view.moveVertically(selection.main, forward).head).number;
  const { decorations } = view.state.field(preview);
  for (let n = doc.lineAt(selection.main.head).number + step; n !== last + step; n += step) {
    const { from } = doc.line(n);
    let hidden = false;
    decorations.between(from, from, (_, __, { spec }) => void (hidden ||= spec.block === true || spec.class?.split(" ").includes("md-blank") === true));
    if (!hidden) continue;
    view.dispatch({ selection: { anchor: from }, scrollIntoView: true });
    return true;
  }
  return false;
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
  Prec.high(keymap.of([{ key: "ArrowDown", run: ontoHidden(true) }, { key: "ArrowUp", run: ontoHidden(false) }])),
];
