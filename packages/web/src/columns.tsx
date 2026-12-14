// The menus of a table's columns. Each action inserts a code cell below the table's cell, as every GUI
// action writes code, and runs nothing. A table is the value of its cell's last statement, so the code
// starts with that expression, as the run that drew the table had it: the cell's code now may give
// another frame. The menu sits in the table's output, not in the table, whose box scrolls sideways and
// would cut it off. While a column's button has focus, the minibuffer lists the same actions, so each
// header cell is kept in a WeakMap with them. Their looks are in app.css.
import { pythonLanguage } from "@codemirror/lang-python";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { CellId, ClientOp } from "@nb/protocol";
import type { Command } from "./commands.ts";
import type { Table } from "./table.ts";
import { Button } from "./ui/button.tsx";
import { Menu, type MenuItem } from "./ui/menu.tsx";

/** The cell whose latest run shows a table. */
export interface TableCell {
  readonly id: CellId;
  /** The code of that run. */
  readonly source: string;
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

/** Headers that look like names but that pandas also writes for labels that aren't strings. */
const NOT_STRINGS = new Set(["True", "False", "None", "inf"]);

/** A column of the frame that `frame` gives, in code. A header that isn't a name may be a number's or a date's, so that one goes by place. */
function columnCode(frame: string, header: readonly string[], at: number): string {
  const name = header[at]!;
  return /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) && !NOT_STRINGS.has(name) ? `"${name}"` : `${frame}.columns[${at}]`;
}

// The plot's Axes goes to `_`, so the kernel shows the figure and not the Axes' repr, and no hint or user name changes.
export function histogram(frame: string, header: readonly string[], at: number): string {
  return `_ = ${frame}[${columnCode(frame, header, at)}].plot.hist()`;
}

export function scatter(frame: string, header: readonly string[], x: number, y: number): string {
  return `_ = ${frame}.plot.scatter(x=${columnCode(frame, header, x)}, y=${columnCode(frame, header, y)})`;
}

/** A number as pandas writes one. Infinity is left out, as a histogram can't have it. */
const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

/** Whether column `at` shows numbers, some of which may be missing, as a histogram needs. A run before NaN marked one left it blank. */
export function numeric(rows: readonly (readonly string[])[], at: number): boolean {
  const values = rows.map((row) => row[at] ?? "").filter((value) => value !== "" && value !== "NaN");
  return values.length > 0 && values.every((value) => NUMBER.test(value));
}

/** A column's open menu: the column, its button, and whether it lists the columns to plot that one against. */
interface OpenMenu {
  readonly at: number;
  readonly button: Element;
  readonly against: boolean;
}

/** The columns of a table that a cell's latest run drew, and their open menu. */
export interface Columns {
  /** The code of the table's frame. */
  readonly frame: string;
  readonly header: readonly string[];
  /** Whether each column shows numbers. */
  readonly numbers: readonly boolean[];
  readonly menu: OpenMenu | null;
  readonly setMenu: (menu: OpenMenu | null) => void;
  /** Inserts a code cell below the table's cell. */
  readonly insert: (source: string) => void;
}

/** The columns of `table`, if `cell`'s latest run drew it. Null in the history view, and for a frame with an index of its own. */
export function useColumns(cell: TableCell | null, table: Table): Columns | null {
  const frame = useMemo(() => (cell === null || table.index ? null : valueCode(cell.source)), [cell?.source, table]);
  const numbers = useMemo(() => (frame === null ? [] : table.header.map((_, at) => numeric(table.rows, at))), [frame, table]);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  if (frame === null || cell === null) return null;
  const insert = (source: string): void => cell.send({ type: "insert", after: cell.id, kind: "code", source });
  return { frame, header: table.header, numbers, menu, setMenu, insert };
}

/** One of a column's actions, given the column's button. Its menu lists it by `label`, and the minibuffer by `command`. */
interface Action {
  readonly label: string;
  readonly command: string;
  readonly run: (button: Element) => void;
}

/** What column `at` offers: a histogram of numbers, and a scatter plot against another column, which its menu lists. */
function actionsOf({ frame, header, numbers, setMenu, insert }: Columns, at: number): Action[] {
  const name = header[at]!;
  const plot = (): void => {
    insert(histogram(frame, header, at));
    setMenu(null);
  };
  const against = (button: Element): void => setMenu({ at, button, against: true });
  return [
    ...(numbers[at] === true ? [{ label: "Plot histogram", command: `Plot histogram of ${name}`, run: plot }] : []),
    ...(header.length > 1 ? [{ label: "Plot against column…", command: `Plot ${name} against…`, run: against }] : []),
  ];
}

/** A column, as the minibuffer acts on it. */
export interface FocusedColumn {
  readonly name: string;
  readonly commands: readonly Command[];
}

/** The column of each header cell that has a button. */
const heads = new WeakMap<Element, { readonly name: string; readonly actions: readonly Action[] }>();

/** The column whose button has focus, if one does. */
export function focusedColumn(): FocusedColumn | undefined {
  const button = document.activeElement;
  const head = button?.closest("th");
  const column = head == null ? undefined : heads.get(head);
  if (button == null || column === undefined) return undefined;
  return { name: column.name, commands: column.actions.map(({ command, run }) => ({ label: command, hint: "inserts code", run: () => run(button) })) };
}

interface ColumnHeadProps {
  readonly columns: Columns;
  readonly at: number;
}

/** A column's name in the table's header. If the column has actions, it is a button that opens their menu. */
export function ColumnHead({ columns, at }: ColumnHeadProps) {
  const { header, menu, setMenu } = columns;
  const name = header[at]!;
  const actions = actionsOf(columns, at);
  if (actions.length === 0) return <th scope="col">{name}</th>;
  const keep = (head: Element | null): void => {
    if (head !== null) heads.set(head, { name, actions });
  };
  return (
    <th scope="col" ref={keep}>
      <Button
        variant="quiet"
        aria-haspopup="menu"
        aria-expanded={menu?.at === at}
        onClick={({ currentTarget }) => {
          currentTarget.focus(); // Safari doesn't when it is clicked, and the menu gives focus back to what had it
          setMenu(menu?.at === at ? null : { at, button: currentTarget, against: false });
        }}
      >
        {name}
        <span aria-hidden="true"> ▾</span>
      </Button>
    </th>
  );
}

interface ColumnMenuProps {
  readonly columns: Columns;
  readonly menu: OpenMenu;
}

/** A column's actions, under its button. `Plot against column…` swaps them for the other columns. A click or focus elsewhere closes it. */
export function ColumnMenu({ columns, menu }: ColumnMenuProps) {
  const { frame, header, setMenu, insert } = columns;
  const { at, button, against } = menu;
  const place = useRef<HTMLDivElement>(null);
  const close = (): void => setMenu(null);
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
      if (target instanceof Node && !place.current?.contains(target) && !button.contains(target)) close();
    };
    addEventListener("pointerdown", away, true);
    addEventListener("focusin", away, true);
    return () => {
      removeEventListener("pointerdown", away, true);
      removeEventListener("focusin", away, true);
    };
  }, []);

  const plot = (y: number) => (): void => {
    insert(scatter(frame, header, at, y));
    close();
  };
  const items: MenuItem[] = against
    ? header.flatMap((other, y) => (y === at ? [] : [{ label: other, onSelect: plot(y) }]))
    : actionsOf(columns, at).map(({ label, run }) => ({ label, onSelect: () => run(button) }));
  return (
    <div ref={place} class="column-menu">
      {/* A new menu, so it focuses its first item */}
      <Menu
        key={String(against)}
        label={against ? `Plot ${header[at]} against` : "Column actions"}
        items={items}
        footer="Each action inserts a code cell below"
        onClose={close}
      />
    </div>
  );
}
