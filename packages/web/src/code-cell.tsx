// A code cell: a CodeMirror editor that sends each change the user makes, and shows the changes that others make.
// Its looks are in app.css.
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { pythonLanguage } from "@codemirror/lang-python";
import { HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, Transaction, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { styleTags, tags } from "@lezer/highlight";
import { useLayoutEffect, useRef } from "preact/hooks";
import type { CellView, ClientOp } from "@nb/protocol";
import { difference, sourceOf, takes, textOf, type Sync } from "./edits.ts";
import type { Store } from "./store.ts";

interface CodeCellProps {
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
  { tag: [tags.string, tags.escape], color: "var(--accent)" },
]);

const EXTENSIONS: Extension = [
  history(),
  keymap.of([...defaultKeymap, ...historyKeymap]),
  python,
  indentUnit.of("    "),
  syntaxHighlighting(colors),
  EditorView.contentAttributes.of({ "aria-label": "Code cell" }),
  // x is the padding of .cm-line, so a caret at a line's start scrolls its cell all the way back. y is the default.
  EditorView.cursorScrollMargin.of({ x: 14, y: 5 }),
];

const readOnly = new Compartment();

export function CodeCell({ cell, store, send }: CodeCellProps) {
  const parent = useRef<HTMLDivElement>(null);
  const editor = useRef<{ readonly view: EditorView; readonly sync: Sync }>(null);
  const closed = store.closed.value !== null;
  // Read before Preact reorders the cells, as moving the editor's element takes its focus.
  const focused = parent.current?.contains(document.activeElement) ?? false;

  // Layout effects, as a key pressed after the paint could send the old text as an edit of the new version.
  useLayoutEffect(() => {
    const sync: Sync = { sent: [], source: cell.source, version: store.version.value };
    const sendEdits = EditorView.updateListener.of(({ state, transactions }) => {
      if (!transactions.some((tr) => tr.docChanged && tr.annotation(Transaction.remote) !== true)) return;
      const source = sourceOf(state.doc.toString());
      sync.sent.push(source);
      send({ type: "edit", cellId: cell.id, source, version: store.version.value });
    });
    const extensions = [EXTENSIONS, readOnly.of([]), sendEdits];
    const view = new EditorView({ parent: parent.current!, doc: textOf(cell.source), extensions });
    editor.current = { view, sync };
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
    if (focused && !parent.current!.contains(document.activeElement)) editor.current!.view.focus();
  });

  return (
    <div
      class="cell cell-code"
      data-cell={cell.id}
      ref={parent}
      // Chrome shows only the caret of an editor that Tab reaches. Done on focus, this would move text under a click.
      onKeyUp={({ key, currentTarget }) => {
        if (key === "Tab") currentTarget.scrollIntoView({ block: "nearest" });
      }}
    />
  );
}
