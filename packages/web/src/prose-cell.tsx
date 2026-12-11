// A markdown cell: rendered, or while it has focus after a click or Enter, the editor of its source.
import { EditorView } from "@codemirror/view";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Editor, type EditorProps } from "./editor.tsx";
import { renderMarkdown } from "./markdown.ts";

export function ProseCell({ cell, store, send }: EditorProps) {
  const parent = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const opened = useRef(false);
  const click = useRef<{ readonly x: number; readonly y: number }>(null);
  const html = useMemo(() => ({ __html: renderMarkdown(cell.source) }), [cell.source]);

  useLayoutEffect(() => {
    if (!editing) return;
    const view = EditorView.findFromDOM(parent.current!)!;
    view.focus();
    const anchor = click.current === null ? view.state.selection.main.head : view.posAtCoords(click.current, false);
    view.dispatch({ selection: { anchor }, scrollIntoView: true });
  }, [editing]);

  const edit = (at: typeof click.current): void => {
    click.current = at;
    opened.current = true;
    setEditing(true);
  };
  const close = (): void => setEditing(false);

  return (
    <div
      ref={parent}
      class="cell cell-prose"
      role="group"
      aria-label="Markdown cell"
      aria-keyshortcuts="Enter"
      tabIndex={editing ? -1 : 0}
      onClick={({ target, clientX: x, clientY: y }) => {
        // A link opens its page, and selecting text is not a click.
        if (editing || (target as Element).closest("a") !== null || !getSelection()!.isCollapsed) return;
        edit({ x, y });
      }}
      onKeyDown={(event) => {
        if (!editing && event.key === "Enter" && event.target === event.currentTarget) {
          event.preventDefault(); // else the editor that now gets focus takes the key too
          edit(null);
        } else if (editing && event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
          event.currentTarget.focus();
          close();
        }
      }}
      onFocusOut={({ currentTarget, relatedTarget }) => {
        // When the window loses focus, the editor stays the active element.
        if (currentTarget.contains((relatedTarget as Node | null) ?? document.activeElement)) return;
        // Closing moves the cells below, so a press on one of those has to end first, to be a click.
        if (document.querySelector(":active") !== null) addEventListener("mouseup", close, { once: true });
        else close();
      }}
    >
      {/* It stays once opened, so undo and edits that the server hasn't answered survive closing it. */}
      {opened.current && (
        <div hidden={!editing}>
          <Editor cell={cell} store={store} send={send} />
        </div>
      )}
      {!editing && <div class="prose" dangerouslySetInnerHTML={html} />}
    </div>
  );
}
