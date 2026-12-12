// The menus of a table's columns. Each action inserts a code cell below the table's cell, as every GUI
// action writes code, and runs nothing. A table is the value of its cell's last statement, so the code
// starts with that expression, as the cell's source has it now. The menu sits in the table's output, not
// in the table, whose box scrolls sideways and would cut it off. Its looks are in app.css.
import { pythonLanguage } from "@codemirror/lang-python";
import { useComputed } from "@preact/signals";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { CellId, ClientOp } from "@nb/protocol";
import type { Store } from "./store.ts";
import { Menu, type MenuItem } from "./ui/menu.tsx";

/** The cell whose latest run shows a table. */
export interface TableCell {
  readonly id: CellId;
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
}

/** Values that need no brackets before a `[` or a `.`. */
const PRIMARY = new Set(["VariableName", "CallExpression", "MemberExpression", "ParenthesizedExpression"]);

/** The code of a cell's last statement, if that is an expression, in brackets if a subscript would split it. Else null. */
export function valueCode(source: string): string | null {
  const tree = pythonLanguage.parser.parse(source);
  let last = tree.topNode.lastChild;
  while (last?.name === "Comment") last = last.prevSibling;
  // The grammar takes an indented line at the top level, which Python refuses.
  if (last === null || (last.from > 0 && source[last.from - 1] !== "\n")) return null;
  if (last.name === "StatementGroup") last = last.lastChild?.name === ";" ? last.lastChild.prevSibling : last.lastChild;
  if (last?.name !== "ExpressionStatement") return null;
  let broken = false;
  tree.iterate({
    from: last.from,
    to: last.to,
    enter: ({ type }) => {
      broken ||= type.isError;
    },
  });
  if (broken) return null;
  const code = source.slice(last.from, last.to);
  const value = last.firstChild;
  return value !== null && value.nextSibling === null && PRIMARY.has(value.name) ? code : `(${code})`;
}

/** A column of the frame that `frame` gives, in code. A header such as `0` may be the number's, so that one goes by place. */
function columnCode(frame: string, header: readonly string[], at: number): string {
  const name = header[at]!;
  return /^\d+$/.test(name) ? `${frame}.columns[${at}]` : JSON.stringify(name); // JSON's escapes are Python's too
}

export function histogram(frame: string, header: readonly string[], at: number): string {
  return `fig = ${frame}[${columnCode(frame, header, at)}].plot.hist()`;
}

export function scatter(frame: string, header: readonly string[], x: number, y: number): string {
  return `fig = ${frame}.plot.scatter(x=${columnCode(frame, header, x)}, y=${columnCode(frame, header, y)})`;
}

/** The code of the value that `cell` shows, as `valueCode` finds it. Typing in another cell doesn't parse this one's source again. */
export function useValueCode(cell: TableCell | null): string | null {
  const source = useComputed(() => cell?.store.cells.value.find(({ id }) => id === cell.id)?.source ?? "");
  return useComputed(() => valueCode(source.value)).value;
}

interface ColumnMenuProps {
  /** The code of the table's frame. */
  readonly frame: string;
  readonly header: readonly string[];
  /** The column's place in `header`. */
  readonly at: number;
  /** The column's button, which opened it. */
  readonly button: HTMLElement;
  /** Inserts a code cell below the table's cell. */
  readonly insert: (source: string) => void;
  readonly onClose: () => void;
}

/** A column's actions, under its button. `Plot against column…` swaps them for the other columns. A click or focus elsewhere closes it. */
export function ColumnMenu({ frame, header, at, button, insert, onClose }: ColumnMenuProps) {
  const place = useRef<HTMLDivElement>(null);
  const [against, setAgainst] = useState(false);
  // Each time it is drawn, as the second menu is wider. It stays in its output, which can be narrower than the table.
  useLayoutEffect(() => {
    const box = place.current!;
    const output = box.offsetParent!.getBoundingClientRect();
    const { left, bottom } = button.getBoundingClientRect();
    const { width } = box.firstElementChild!.getBoundingClientRect();
    Object.assign(box.style, { left: `${Math.max(0, Math.min(left, output.right - width) - output.left)}px`, top: `${bottom - output.top}px` });
  });
  // Not a useEffect, which waits for the next frame and so could miss the first click elsewhere.
  useLayoutEffect(() => {
    const away = ({ target }: Event): void => {
      if (target instanceof Node && !place.current?.contains(target) && !button.contains(target)) onClose();
    };
    addEventListener("pointerdown", away, true);
    addEventListener("focusin", away, true);
    return () => {
      removeEventListener("pointerdown", away, true);
      removeEventListener("focusin", away, true);
    };
  }, []);

  const act = (source: string) => (): void => {
    insert(source);
    onClose();
  };
  const name = header[at]!;
  const items: MenuItem[] = against
    ? header.flatMap((other, y) => (y === at ? [] : [{ label: other, onSelect: act(scatter(frame, header, at, y)) }]))
    : [
        { label: "Plot histogram", onSelect: act(histogram(frame, header, at)) },
        ...(header.length > 1 ? [{ label: "Plot against column…", onSelect: () => setAgainst(true) }] : []),
      ];
  return (
    <div ref={place} class="column-menu">
      {/* A new menu, so it focuses its first item */}
      <Menu
        key={String(against)}
        label={against ? `Plot ${name} against` : "Column actions"}
        items={items}
        footer="Each action inserts a code cell below"
        onClose={onClose}
      />
    </div>
  );
}
