// What the minibuffer lists for a place in the notebook, and how a key event reads in its notation.
// Plain functions of the store, so they are tested without a page. status.tsx runs them.
// A command that inserts a cell puts the insert in `store.inserting`, so its cell takes focus once it arrives.
import type { CellId, ClientOp, InsertOp } from "@nb/protocol";
import type { Store } from "./store.ts";

export interface Command {
  readonly label: string;
  /** Its shortcut, as `keysOf` reads one. */
  readonly keys?: string;
  readonly hint?: string;
  readonly run: () => void;
}

/** What the commands need of the drawn cells. */
export interface Page {
  /** Gives a cell focus: a code cell's editor, or a markdown cell's rendered text. */
  readonly focus: (cellId: CellId) => void;
  /** A cell's text as its editor shows it, as a source. */
  readonly source: (cellId: CellId) => string;
  /** Shows help for the name at the caret in a code cell's editor. */
  readonly help: (cellId: CellId) => void;
}

/**
 * What can be done to the notebook and the kernel, for the cell `cellId` or for none.
 * `pin` opens that cell's pin dialog, and is given only when its outputs have one. `compare` opens its history.
 * `versions` lists the saved versions of the file.
 */
export function commands(
  store: Store,
  send: (op: ClientOp) => void,
  page: Page,
  cellId: CellId | null,
  pin?: () => void,
  compare?: () => void,
  versions?: () => void,
): Command[] {
  if (store.path.value === null || store.closed.value !== null) return [];
  const cells = store.cells.value;
  const at = cells.findIndex(({ id }) => id === cellId);
  const cell = cells[at];
  const code = cell?.kind === "code";
  const list: Command[] = [];
  const last = cells.at(-1)?.id ?? null;
  const insert = (op: InsertOp): void => {
    store.inserting.value = op;
    send(op);
  };
  if (cell !== undefined) {
    const run = (): void => send({ type: "run", cellIds: [cell.id] });
    const next = (): void => {
      const below = cells[at + 1];
      if (below === undefined) insert({ type: "insert", after: cell.id, kind: "code", source: "" });
      else page.focus(below.id);
    };
    if (code) {
      list.push({ label: "Run cell", run });
      list.push({ label: "Run cell and go to next", keys: "⇧↵", run: () => { run(); next(); } });
    } else list.push({ label: "Go to next cell", keys: "⇧↵", run: next });
  }
  // As `nb run`: the server stops at the first cell that fails.
  const all = cells.flatMap(({ id, kind, attrs }) => (kind === "code" && !attrs.some(({ key }) => key === "skip") ? [id] : []));
  if (all.length > 0) list.push({ label: "Run all cells", run: () => send({ type: "run", cellIds: all }) });
  list.push({ label: "Insert code cell below", keys: "⌘↵", run: () => insert({ type: "insert", after: cell?.id ?? last, kind: "code", source: "" }) });
  if (cell !== undefined) {
    const previous = cells[at - 1]?.id ?? null;
    list.push({ label: "Insert code cell above", keys: "⌘⇧↵", run: () => insert({ type: "insert", after: previous, kind: "code", source: "" }) });
    list.push({
      label: code ? "Switch cell to markdown" : "Switch cell to code",
      keys: "⌘⇧M",
      run: () => {
        insert({ type: "insert", after: cell.id, kind: code ? "md" : "code", source: page.source(cell.id) });
        send({ type: "delete", cellId: cell.id });
      },
    });
    const below = cells[at + 1];
    list.push({
      label: "Delete cell",
      keys: "⌘⇧⌫",
      run: () => {
        send({ type: "delete", cellId: cell.id });
        const to = below ?? cells[at - 1];
        if (to !== undefined) page.focus(to.id);
      },
    });
    const above = at < 2 ? null : cells[at - 2]!.id;
    if (at > 0) list.push({ label: "Move cell up", keys: "⌘⇧↑", run: () => send({ type: "move", cellId: cell.id, after: above }) });
    if (below !== undefined) list.push({ label: "Move cell down", keys: "⌘⇧↓", run: () => send({ type: "move", cellId: cell.id, after: below.id }) });
    if (code && pin !== undefined) list.push({ label: "Pin output to file…", keys: "⌘⇧E", run: pin });
    if (code && compare !== undefined) list.push({ label: "Compare output versions", keys: "⌘⇧H", run: compare });
    if (code) list.push({ label: "Show help", keys: "⌘I", run: () => page.help(cell.id) });
  }
  const entry = store.scratch.value.at(-1);
  if (entry !== undefined) list.push({ label: "Promote latest scratch entry", run: () => send({ type: "promote", entryId: entry.id }) });
  if (versions !== undefined) list.push({ label: "Restore from file history…", run: versions });
  list.push({ label: "Interrupt kernel", run: () => send({ type: "interrupt" }) });
  list.push({ label: "Restart kernel", hint: "loses variables", run: () => send({ type: "restart" }) });
  return list;
}

/** The saved versions of the file, newest first, each restoring itself. None until the server answers. */
export function savedVersions(store: Store, send: (op: ClientOp) => void): Command[] {
  const answer = store.fileHistory.value;
  if (answer === null) return [];
  if (answer.versions.length === 0) return [{ label: "No saved versions yet", hint: "nb keeps one as it saves an edit", run: () => {} }];
  return [...answer.versions].reverse().map(({ id, at }, i) => ({
    label: new Date(at).toLocaleString("sv-SE"), // 2026-12-11 14:02:13, in local time
    ...(i === 0 ? { hint: "latest" } : {}), // a restore keeps two in the same second
    run: () => send({ type: "restore", id }),
  }));
}

/** What the `ACTING ON` line names: `cell 2` for the second code cell, or `markdown cell`. */
export function actingOn(store: Store, cellId: CellId | null): string | undefined {
  const cells = store.cells.value;
  if (cells.some(({ id, kind }) => id === cellId && kind === "md")) return "markdown cell";
  const number = cells.filter(({ kind }) => kind === "code").findIndex(({ id }) => id === cellId) + 1;
  return number === 0 ? undefined : `cell ${number}`;
}

/** The commands whose label contains `query`, ignoring case. */
export function matching(list: readonly Command[], query: string): Command[] {
  return list.filter(({ label }) => label.toLowerCase().includes(query.toLowerCase()));
}

type KeyLike = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

const NAMES: Readonly<Record<string, string>> = { Enter: "↵", ArrowUp: "↑", ArrowDown: "↓", Backspace: "⌫" };

/** One character that is neither ASCII nor Latin, such as `л` on a Russian layout or `؛` on an Arabic one. */
const NON_LATIN = /^[^\p{ASCII}\p{Script=Latin}]$/u;

/**
 * A key event as the minibuffer shows it, such as `⌘⇧E`, where ⌘ is Ctrl unless `mac`. Null with Alt or the other one of Meta and Ctrl.
 * A non-Latin character on a letter key reads as that key's Latin letter, so ⌘K works on a Russian layout.
 */
export function keysOf({ key, code, metaKey, ctrlKey, altKey, shiftKey }: KeyLike, mac: boolean): string | null {
  if (altKey || (mac ? ctrlKey : metaKey)) return null;
  const typed = NON_LATIN.test(key) && /^Key[A-Z]$/.test(code) ? code.slice(3) : key;
  const name = NAMES[typed] ?? (typed.length === 1 ? typed.toUpperCase() : typed);
  return `${(mac ? metaKey : ctrlKey) ? "⌘" : ""}${shiftKey ? "⇧" : ""}${name}`;
}
