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
  // The cell or Scratch section that focus went to when this cell closed, and where that was in the window.
  const next = useRef<{ readonly element: Element; readonly top: number }>(null);
  const html = useMemo(() => ({ __html: renderMarkdown(cell.source) }), [cell.source]);

  useLayoutEffect(() => {
    if (!editing) {
      if (next.current === null) return;
      const { element, top } = next.current;
      element.closest(".document")!.scrollTop += element.getBoundingClientRect().top - top;
      return;
    }
    const view = EditorView.findFromDOM(parent.current!)!;
    // Runs once the editor has measured its lines. A request makes `posAtCoords` measure them first.
    view.requestMeasure({ read: () => {}, write: () => parent.current?.style.removeProperty("min-height") });
    const anchor = click.current === null ? view.state.selection.main.head : view.posAtCoords(click.current, false);
    view.focus(); // after measuring, which scrolls the notebook if the editor has focus
    view.dispatch({ selection: { anchor }, scrollIntoView: true });
    // Focus put the caret at the start. CodeMirror misses that if `anchor` is where the caret was the last time.
    const { node, offset } = view.domAtPos(anchor);
    getSelection()!.collapse(node, offset);

    addEventListener("mouseup", leave);
    addEventListener("dragend", leave);
    return () => {
      removeEventListener("mouseup", leave);
      removeEventListener("dragend", leave);
    };
  }, [editing]);

  const edit = (at: typeof click.current): void => {
    click.current = at;
    opened.current = true;
    // Until it has measured its lines, the editor is short, which would scroll a notebook that is at its end.
    parent.current!.style.minHeight = `${parent.current!.offsetHeight}px`;
    setEditing(true);
  };
  const close = (): void => {
    const element = document.activeElement!.closest(".cell, .scratch");
    next.current = element && { element, top: element.getBoundingClientRect().top };
    setEditing(false);
  };
  // Waits for focus to arrive, and for a click to find the cells below where they are until this one closes.
  const leave = (): void => {
    setTimeout(() => {
      if (parent.current?.contains(document.activeElement) === false) close();
    });
  };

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
          event.currentTarget.focus({ preventScroll: true }); // close() keeps the cell where it is
          close();
        }
      }}
      onFocusOut={() => {
        if (editing && document.querySelector(":active") === null) leave(); // else when the press ends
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
