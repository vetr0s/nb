// A cell's CodeMirror editor. It sends each change the user makes, shows the changes that others make, and
// shows the hints of the cell's variables. A code cell's completes and shows help from the kernel (assist.ts).
// Made for the cell in `store.focus`, it takes focus. Its looks are in app.css.
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { pythonLanguage } from "@codemirror/lang-python";
import { HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, Transaction, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap } from "@codemirror/view";
import { styleTags, tags } from "@lezer/highlight";
import { useLayoutEffect, useRef } from "preact/hooks";
import type { CellView, ClientOp, VarInfo } from "@nb/protocol";
import { assist } from "./assist.ts";
import { difference, sourceOf, takes, textOf, type Sync } from "./edits.ts";
import { hintLines } from "./hints.ts";
import type { Store } from "./store.ts";

export interface EditorProps {
  readonly cell: CellView;
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
}

// The grammar tags the `*` of `*args` and an f-string's format as keywords, and not the `type` of `type X = int`.
const python = pythonLanguage.configure({
  props: [styleTags({ '"*" "**" FormatConversion FormatSpec': [], type: tags.keyword })],
});

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.bool], color: "var(--keyword)" },
  { tag: [tags.string, tags.escape], color: "var(--string)" },
]);

const EXTENSIONS: Extension = [
  history(),
  keymap.of([...defaultKeymap, ...historyKeymap]),
];

const CODE: Extension = [
  python,
  indentUnit.of("    "),
  syntaxHighlighting(colors),
  EditorView.contentAttributes.of({ "aria-label": "Code cell" }),
  // x is the padding of .cm-line, so a caret at a line's start scrolls its cell all the way back. y is the default.
  EditorView.cursorScrollMargin.of({ x: 14, y: 5 }),
];

const MARKDOWN: Extension = [EditorView.lineWrapping, EditorView.contentAttributes.of({ "aria-label": "Markdown source" })];

const readOnly = new Compartment();
const hints = new Compartment();

class Hint extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  override eq(other: Hint): boolean {
    return other.text === this.text;
  }
  toDOM(): HTMLElement {
    const hint = document.createElement("span");
    hint.className = "var-hint";
    hint.textContent = this.text;
    return hint;
  }
  // So a click on it puts the caret at the line's end, as a click past the text does.
  override ignoreEvent(): boolean {
    return false;
  }
}

/** Hints of `vars` at the end of the lines that first assign them, kept there as the text changes. */
function hintsOf(vars: readonly VarInfo[]): Extension {
  return EditorView.decorations.compute(["doc"], ({ doc }) =>
    Decoration.set([...hintLines(doc.toString(), vars)].map(([line, text]) => Decoration.widget({ widget: new Hint(text), side: 1 }).range(doc.line(line).to))),
  );
}

export function Editor({ cell, store, send }: EditorProps) {
  const parent = useRef<HTMLDivElement>(null);
  const editor = useRef<{ readonly view: EditorView; readonly sync: Sync }>(null);
  const closed = store.closed.value !== null;
  const vars = store.vars.value.get(cell.id);

  // Layout effects, as a key pressed after the paint could send the old text as an edit of the new version.
  useLayoutEffect(() => {
    const sync: Sync = { sent: [], source: cell.source, version: store.version.value };
    const sendEdits = EditorView.updateListener.of(({ state, transactions }) => {
      if (!transactions.some((tr) => tr.docChanged && tr.annotation(Transaction.remote) !== true)) return;
      const source = sourceOf(state.doc.toString());
      sync.sent.push(source);
      send({ type: "edit", cellId: cell.id, source, version: store.version.value });
    });
    const kind = cell.kind === "code" ? [CODE, assist(store, send)] : MARKDOWN;
    const extensions = [EXTENSIONS, kind, readOnly.of([]), hints.of([]), sendEdits];
    const view = new EditorView({ parent: parent.current!, doc: textOf(cell.source), extensions });
    editor.current = { view, sync };
    if (store.focus.peek() === cell.id) {
      store.focus.value = null;
      view.focus();
      view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true });
      view.dom.closest(".cell")?.scrollIntoView({ block: "nearest" });
    }
    return () => view.destroy();
  }, []);

  useLayoutEffect(() => {
    const { view, sync } = editor.current!;
    if (!takes(sync, cell.source, store.version.value)) return;
    view.dispatch({
      changes: difference(view.state.doc.toString(), textOf(cell.source)),
      annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
    });
  }, [cell]);

  useLayoutEffect(() => {
    editor.current!.view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(closed)) });
  }, [closed]);

  useLayoutEffect(() => {
    editor.current!.view.dispatch({ effects: hints.reconfigure(vars === undefined ? [] : hintsOf(vars)) });
  }, [vars]);

  return <div ref={parent} />;
}
