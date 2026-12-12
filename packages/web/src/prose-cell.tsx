// A markdown cell: rendered, or while it has focus after a click or Enter, the editor of its source.
import { EditorView } from "@codemirror/view";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Editor, type EditorProps } from "./editor.tsx";
import { blockSpan, renderMarkdown } from "./markdown.ts";

/**
 * A click on the rendered text: its x, its height below the nearest block's top, that block's place in `.prose`, else
 * -1, its `part` of the block, and on code or a table, its source line below that part's first shown line.
 */
interface Click {
  readonly x: number;
  readonly y: number;
  readonly block: number;
  readonly part: number;
  readonly row: number | null;
}

/** The place of the element nearest this height in the window, else -1. */
function nearest(elements: readonly Element[], y: number): number {
  const distances = elements.map((element) => {
    const { top, bottom } = element.getBoundingClientRect();
    return Math.max(top - y, y - bottom, 0);
  });
  return distances.indexOf(Math.min(...distances));
}

/** Where a click goes in the source: its row, or its height below the block's first shown line, kept inside the block. */
function clickedAt(view: EditorView, { x, y, block, part, row }: Click): number {
  const span = blockSpan(view.state.doc.toString(), block, part);
  if (span === undefined) return 0;
  const { doc } = view.state;
  // The source has blank lines and markup, so a long cell's source lines are lower than the text they render.
  view.lineBlockAtHeight(0); // measures the lines, which `lineBlockAt` doesn't
  const top = row === null
    ? view.lineBlockAt(span.top).top + y
    : view.lineBlockAt(doc.line(Math.min(doc.lineAt(span.top).number + row, doc.lineAt(span.to).number)).from).top + view.defaultLineHeight / 2;
  const at = view.posAtCoords({ x, y: view.documentTop + top }, false);
  return Math.min(Math.max(at, span.from), span.to);
}

export function ProseCell({ cell, store, send }: EditorProps) {
  const parent = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const opened = useRef(false);
  const click = useRef<Click>(null);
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
    // Runs once the editor has measured its lines. A request makes `clickedAt` measure them first.
    view.requestMeasure({ read: () => {}, write: () => parent.current?.style.removeProperty("min-height") });
    const anchor = click.current === null ? view.state.selection.main.head : clickedAt(view, click.current);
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

  const edit = (at: Click | null): void => {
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
      onClick={({ currentTarget, target, clientX: x, clientY: y }) => {
        // A link opens its page, and selecting text is not a click.
        if (editing || (target as Element).closest("a") !== null || !getSelection()!.isCollapsed) return;
        // A click in the margin between two blocks goes to the nearer one.
        const blocks = [...currentTarget.querySelector(".prose")!.children];
        const block = nearest(blocks, y);
        const element = blocks[block];
        const below = y - (element?.getBoundingClientRect().top ?? 0);
        // Code and tables are mapped by row, as rows aren't lines. Part 0 is the block, then come those inside it.
        const parts = element === undefined ? [] : [element, ...element.querySelectorAll("pre, table")];
        const part = Math.max(parts.findLastIndex((candidate) => candidate.contains(target as Node)), 0);
        const shown = parts[part];
        let row: number | null = null;
        if (shown instanceof HTMLPreElement) {
          const style = getComputedStyle(shown);
          // A click in the bottom padding goes to the last row, not to the fence below it. Each row ends in "\n".
          const last = shown.textContent!.split("\n").length - 2;
          row = Math.max(Math.min(Math.floor((y - shown.getBoundingClientRect().top - parseFloat(style.paddingTop)) / parseFloat(style.lineHeight)), last), 0);
        } else if (shown instanceof HTMLTableElement) {
          // The table is a block, so a click right of short rows is on no row. The `|---|` line shows no row.
          const index = nearest([...shown.rows], y);
          row = index === 0 ? 0 : index + 1;
        }
        edit({ x, y: below, block, part, row });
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
