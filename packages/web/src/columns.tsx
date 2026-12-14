// The menus of a table's columns. Each action inserts a code cell below the table's cell, as every GUI
// action writes code, and runs nothing. A table is the value of its cell's last statement. Only one that
// is a variable gets menus, and the code names it as the run that drew the table did, as running any
// other expression again could take hours or give other rows. The kernel says which columns of the CSV
// are the frame's index and which hold numbers, and only those get menus. The menu sits in the table's output, not in the table,
// whose box scrolls sideways and would cut it off. While a column's button has focus, the minibuffer
// lists the same actions, so each header cell is kept in a WeakMap with them. Their looks are in app.css.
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

/** The variable that a cell's last statement is, unless a `;` hides the cell's value. Else null. */
export function frameName(source: string): string | null {
  let last = pythonLanguage.parser.parse(source).topNode.lastChild;
  while (last?.name === "Comment") last = last.prevSibling;
  // The grammar takes an indented line at the top level, which Python refuses.
  if (last === null || (last.from > 0 && source[last.from - 1] !== "\n")) return null;
  if (last.name === "StatementGroup") last = last.lastChild;
  const value = last?.name === "ExpressionStatement" ? last.firstChild : null;
  return value?.name === "VariableName" && value.nextSibling === null ? source.slice(value.from, value.to) : null;
}

/** Headers that look like names but that pandas also writes for labels that aren't strings. */
const NOT_STRINGS = new Set(["True", "False", "None", "inf"]);

/** Whether a header is a string label. One that isn't a name may be a number's or a date's, so that one goes by place. */
function isName(name: string): boolean {
  return /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) && !NOT_STRINGS.has(name);
}

function columnCode(frame: string, header: readonly string[], at: number): string {
  return isName(header[at]!) ? `"${header[at]}"` : `${frame}.columns[${at}]`;
}

// Each ends in `;`, so the kernel shows the figure and not the Axes' repr, and binds no name.
export function histogram(frame: string, header: readonly string[], at: number): string {
  return `${frame}${isName(header[at]!) ? `["${header[at]}"]` : `.iloc[:, ${at}]`}.plot.hist();`;
}

export function scatter(frame: string, header: readonly string[], x: number, y: number): string {
  return `${frame}.plot.scatter(x=${columnCode(frame, header, x)}, y=${columnCode(frame, header, y)});`;
}

/** The columns of a table that follow its frame's index. */
export interface FrameColumns {
  /** How many of the table's columns are the index's. */
  readonly offset: number;
  readonly header: readonly string[];
  /** What the kernel said each is, as FRAME_COLUMNS has it. */
  readonly kinds: readonly string[];
}

/** The columns of a table, by `kinds`, what the kernel said of each column of its CSV. Null if it said nothing, or of other columns. */
export function frameColumns(table: Table, kinds: string | undefined): FrameColumns | null {
  const all = kinds?.split(",");
  const shown = table.index ? all : all?.slice(1); // a table drops an index that counts its rows
  if (shown === undefined || shown.length !== table.header.length) return null;
  const offset = shown.lastIndexOf("index") + 1;
  return { offset, header: table.header.slice(offset), kinds: shown.slice(offset) };
}

/** A column's open menu: the column, its button, and whether it lists the columns to plot that one against. */
interface OpenMenu {
  readonly at: number;
  readonly button: Element;
  readonly against: boolean;
}

/** The columns of a frame that a cell's latest run drew, and their open menu. */
export interface Columns extends FrameColumns {
  /** The variable that holds the frame. */
  readonly frame: string;
  readonly menu: OpenMenu | null;
  readonly setMenu: (menu: OpenMenu | null) => void;
  /** Inserts a code cell below the table's cell. */
  readonly insert: (source: string) => void;
}

/** The columns of `table`, if `cell`'s latest run drew it and ends in a variable. Null in the history view. */
export function useColumns(cell: TableCell | null, table: Table, kinds: string | undefined): Columns | null {
  const frame = useMemo(() => (cell === null ? null : frameName(cell.source)), [cell?.source]);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const columns = frameColumns(table, kinds);
  if (frame === null || cell === null || columns === null) return null;
  const insert = (source: string): void => cell.send({ type: "insert", after: cell.id, kind: "code", source });
  return { ...columns, frame, menu, setMenu, insert };
}

/** One of a column's actions, given the column's button. Its menu lists it by `label`, and the minibuffer by `command`. */
interface Action {
  readonly label: string;
  readonly command: string;
  readonly run: (button: Element) => void;
}

/** Whether a column of this kind holds ints or floats, as a histogram and a scatter plot need. */
function holdsNumbers(kind: string | undefined): boolean {
  return kind === "number" || kind === "float16";
}

/**
 * The columns that a scatter plot of column `at` can take as its y. Only numbers, as pandas' drops bools and fails on mixed
 * objects. A column of float16 is never its x, as pandas has no float16 index.
 */
export function scatterTargets({ kinds }: FrameColumns, at: number): number[] {
  return kinds[at] === "number" ? kinds.flatMap((kind, y) => (holdsNumbers(kind) && y !== at ? [y] : [])) : [];
}

/** What a column of numbers offers: a histogram, and a scatter plot against another such column, which its menu lists. */
export function actionsOf(columns: Columns, at: number): Action[] {
  const { frame, header, kinds, setMenu, insert } = columns;
  const name = header[at]!;
  const plot = (): void => {
    insert(histogram(frame, header, at));
    setMenu(null);
  };
  const against = (button: Element): void => setMenu({ at, button, against: true });
  return [
    ...(holdsNumbers(kinds[at]) ? [{ label: "Plot histogram", command: `Plot histogram of ${name}`, run: plot }] : []),
    ...(scatterTargets(columns, at).length > 0 ? [{ label: "Plot against column…", command: `Plot ${name} against…`, run: against }] : []),
  ];
}

/** A column, as the minibuffer acts on it. */
export interface FocusedColumn {
  readonly name: string;
  readonly commands: readonly Command[];
}

/** The column of each header cell that has a button. */
const heads = new WeakMap<Element, { readonly name: string; readonly actions: readonly Action[] }>();

/**
 * The column whose button has focus, if one does. A command finds its column again when it runs, as a run of the cell
 * may have drawn another table. If that table has no such command, it gives `gone` the cell and what to tell the user.
 */
export function focusedColumn(gone: (cellId: CellId, why: string) => void): FocusedColumn | undefined {
  const head = document.activeElement?.closest("th");
  const column = head == null ? undefined : heads.get(head);
  const cell = head?.closest(".outputs")?.getAttribute("data-cell");
  if (column === undefined || cell == null) return undefined;
  const run = (command: string) => (): void => {
    for (const now of document.querySelectorAll(`.outputs[data-cell="${CSS.escape(cell)}"] th`)) {
      const action = heads.get(now)?.actions.find((a) => a.command === command);
      if (action === undefined) continue;
      const button = now.firstElementChild as HTMLElement;
      button.focus(); // the minibuffer gave focus back to the button it opened on, which may be gone
      return action.run(button);
    }
    gone(cell, `${command} did nothing, as its table changed while the minibuffer was open. Wait for the cell's run to end, then pick the column again.`);
  };
  return { name: column.name, commands: column.actions.map(({ command }) => ({ label: command, hint: "inserts code", run: run(command) })) };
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
    ? scatterTargets(columns, at).map((y) => ({ label: header[y]!, onSelect: plot(y) }))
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
