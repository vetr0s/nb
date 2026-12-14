// What the minibuffer lists for a place in the notebook, and what each command sends. The scenes check
// the keys, the focus and what reaches the file.
import { expect, test } from "bun:test";
import { signal } from "@preact/signals";
import { PROTOCOL_VERSION, type CellId, type CellView, type ClientOp, type InsertOp, type ServerBroadcast } from "@nb/protocol";
import { actingOn, commands, keysOf, matching, savedVersions, type Command, type Page } from "../src/commands.ts";
import { sidebarCommand } from "../src/sidebar.tsx";
import { applyBroadcast, createStore, type Store } from "../src/store.ts";
import { themeCommand } from "../src/theme.ts";

const cell = (id: string, kind: CellView["kind"] = "code"): CellView => ({ id, kind, source: "", attrs: [] });
/** c1, c3 and c4 are the code cells 1, 2 and 3. */
const CELLS = [cell("c1"), cell("c2", "md"), cell("c3"), cell("c4")];

const snapshot = (cells = CELLS): ServerBroadcast => ({ type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells });

function storeWith(...messages: readonly ServerBroadcast[]): Store {
  const store = createStore();
  for (const message of [snapshot(), ...messages]) applyBroadcast(store, message);
  return store;
}

/** What a command run did: the ops it sent and the cells it focused. Each cell's editor shows `typed`. */
interface Done {
  readonly sent: ClientOp[];
  readonly focused: CellId[];
}

/** The commands for `cellId`, and what they do. `helped` lists the cells whose help was asked for. */
function listed(store: Store, cellId: string | null, pin?: () => void, compare?: () => void): Done & { list: Command[]; helped: CellId[] } {
  const sent: ClientOp[] = [];
  const focused: CellId[] = [];
  const helped: CellId[] = [];
  const page: Page = { focus: (id) => void focused.push(id), source: () => "typed\n", help: (id) => void helped.push(id) };
  return { list: commands(store, (op) => sent.push(op), page, cellId, pin, compare), sent, focused, helped };
}

const shown = (list: readonly Command[]): (readonly [string, string?, string?])[] => list.map(({ label, keys, hint }) => [label, keys, hint]);
const labels = (list: readonly Command[]): string[] => list.map(({ label }) => label);

/** Runs the command labelled `label` and returns what it did. */
function ran(store: Store, cellId: string | null, label: string): Done {
  const { list, helped: _, ...done } = listed(store, cellId);
  list.find((command) => command.label === label)!.run();
  return done;
}

const sends = (store: Store, cellId: string | null, label: string): ClientOp[] => ran(store, cellId, label).sent;

const NO_CELL = ["Run all cells", "Insert code cell below", "Interrupt kernel", "Restart kernel"];

test("a cell in the middle gets every cell command, in order", () => {
  const store = storeWith();
  expect(shown(listed(store, "c3").list)).toEqual([
    ["Run cell", undefined, undefined],
    ["Run cell and go to next", "⇧↵", undefined],
    ["Run all cells", undefined, undefined],
    ["Insert code cell below", "⌘↵", undefined],
    ["Insert code cell above", "⌘⇧↵", undefined],
    ["Switch cell to markdown", "⌘⇧M", undefined],
    ["Delete cell", "⌘⇧⌫", undefined],
    ["Move cell up", "⌘⇧↑", undefined],
    ["Move cell down", "⌘⇧↓", undefined],
    ["Show help", "⌘I", undefined],
    ["Interrupt kernel", undefined, undefined],
    ["Restart kernel", undefined, "loses variables"],
  ]);
  let pinned = 0;
  const { list } = listed(store, "c3", () => pinned++);
  expect(shown(list.slice(8, 10))).toEqual([
    ["Move cell down", "⌘⇧↓", undefined],
    ["Pin output to file…", "⌘⇧E", undefined],
  ]);
  list[9]!.run();
  expect(pinned).toBe(1);
  let compared = 0;
  const compare = (): void => void compared++;
  const both = listed(store, "c3", () => pinned++, compare).list;
  expect(shown(both.slice(8, 13))).toEqual([
    ["Move cell down", "⌘⇧↓", undefined],
    ["Pin output to file…", "⌘⇧E", undefined],
    ["Compare output versions", "⌘⇧H", undefined],
    ["Show help", "⌘I", undefined],
    ["Interrupt kernel", undefined, undefined],
  ]);
  const unpinned = listed(store, "c3", undefined, compare).list;
  expect(shown(unpinned.slice(8, 10))).toEqual([
    ["Move cell down", "⌘⇧↓", undefined],
    ["Compare output versions", "⌘⇧H", undefined],
  ]);
  unpinned[9]!.run();
  expect(compared).toBe(1);
  expect(labels(listed(store, null, undefined, compare).list)).toEqual(NO_CELL);
});

test("a markdown cell gets the commands that fit it", () => {
  const { list } = listed(storeWith(), "c2", () => {}, () => {});
  expect(shown(list)).toEqual([
    ["Go to next cell", "⇧↵", undefined],
    ["Run all cells", undefined, undefined],
    ["Insert code cell below", "⌘↵", undefined],
    ["Insert code cell above", "⌘⇧↵", undefined],
    ["Switch cell to code", "⌘⇧M", undefined],
    ["Delete cell", "⌘⇧⌫", undefined],
    ["Move cell up", "⌘⇧↑", undefined],
    ["Move cell down", "⌘⇧↓", undefined],
    ["Interrupt kernel", undefined, undefined],
    ["Restart kernel", undefined, "loses variables"],
  ]);
});

test("the first cell can't move up and the last can't move down", () => {
  const store = storeWith();
  expect(labels(listed(store, "c1").list)).not.toContain("Move cell up");
  expect(labels(listed(store, "c1").list)).toContain("Move cell down");
  expect(labels(listed(store, "c4").list)).not.toContain("Move cell down");
  expect(labels(listed(store, "c4").list)).toContain("Move cell up");
  const first = storeWith(snapshot([cell("c2", "md"), cell("c1"), cell("c3")]));
  expect(labels(listed(first, "c2").list)).not.toContain("Move cell up");
  expect(labels(listed(first, "c2").list)).toContain("Move cell down");
});

test("without a cell, only the commands that need none", () => {
  expect(labels(listed(storeWith(), null).list)).toEqual(NO_CELL);
  expect(labels(listed(storeWith({ type: "cellDeleted", cellId: "c3" }), "c3").list)).toEqual(NO_CELL);
});

test("scratch entries add a promote of the newest", () => {
  const entries = [{ id: "s1", source: "a\n", at: 1 }, { id: "s2", source: "b\n", at: 2 }];
  const store = storeWith({ type: "scratch", entries });
  expect(labels(listed(store, null).list)).toEqual(["Run all cells", "Insert code cell below", "Promote latest scratch entry", "Interrupt kernel", "Restart kernel"]);
  expect(labels(listed(store, "c3").list).slice(-3)).toEqual(["Promote latest scratch entry", "Interrupt kernel", "Restart kernel"]);
  expect(sends(store, null, "Promote latest scratch entry")).toEqual([{ type: "promote", entryId: "s2" }]);
});

test("the file history command opens the saved versions, newest first, and each restores its own", () => {
  const store = storeWith({ type: "scratch", entries: [{ id: "s1", source: "a\n", at: 1 }] });
  let opened = 0;
  for (const cellId of ["c3", null]) {
    const list = commands(store, () => {}, { focus: () => {}, source: () => "", help: () => {} }, cellId, undefined, undefined, () => void opened++);
    expect(labels(list).slice(-4)).toEqual(["Promote latest scratch entry", "Restore from file history…", "Interrupt kernel", "Restart kernel"]);
    list.at(-3)!.run();
  }
  expect(opened).toBe(2);

  const sent: ClientOp[] = [];
  expect(savedVersions(store, (op) => sent.push(op))).toEqual([]); // until the server answers
  const at = (minute: number): number => new Date(2026, 11, 11, 14, minute, 13).getTime(); // labels show local time
  applyBroadcast(store, { type: "fileHistory", versions: [{ id: 3, at: at(2) }, { id: 7, at: at(3) }] });
  const versions = savedVersions(store, (op) => sent.push(op));
  expect(shown(versions)).toEqual([["2026-12-11 14:03:13", undefined, "latest"], ["2026-12-11 14:02:13", undefined, undefined]]);
  versions[1]!.run();
  expect(sent).toEqual([{ type: "restore", id: 3 }]);

  applyBroadcast(store, { type: "fileHistory", versions: [] });
  const none = savedVersions(store, (op) => sent.push(op));
  expect(shown(none)).toEqual([["No saved versions yet", undefined, "nb keeps one as it saves an edit"]]);
  none[0]!.run();
  expect(sent).toHaveLength(1);
});

test("each command sends its op", () => {
  const store = storeWith();
  expect(sends(store, "c3", "Run cell")).toEqual([{ type: "run", cellIds: ["c3"] }]);
  expect(sends(store, "c3", "Insert code cell below")).toEqual([{ type: "insert", after: "c3", kind: "code", source: "" }]);
  expect(sends(store, "c3", "Delete cell")).toEqual([{ type: "delete", cellId: "c3" }]);
  expect(sends(store, "c3", "Move cell up")).toEqual([{ type: "move", cellId: "c3", after: "c1" }]);
  expect(sends(store, "c3", "Move cell down")).toEqual([{ type: "move", cellId: "c3", after: "c4" }]);
  expect(sends(store, "c3", "Interrupt kernel")).toEqual([{ type: "interrupt" }]);
  expect(sends(store, "c3", "Restart kernel")).toEqual([{ type: "restart" }]);
  expect(sends(store, null, "Insert code cell below")).toEqual([{ type: "insert", after: "c4", kind: "code", source: "" }]);
  const short = storeWith(snapshot([cell("c1"), cell("c3"), cell("c4")]));
  expect(sends(short, "c3", "Move cell up")).toEqual([{ type: "move", cellId: "c3", after: null }]);
  const empty = storeWith(snapshot([]));
  expect(sends(empty, null, "Insert code cell below")).toEqual([{ type: "insert", after: null, kind: "code", source: "" }]);

  expect(sends(store, "c3", "Insert code cell above")).toEqual([{ type: "insert", after: "c2", kind: "code", source: "" }]);
  expect(sends(store, "c1", "Insert code cell above")).toEqual([{ type: "insert", after: null, kind: "code", source: "" }]);
  expect(sends(store, "c3", "Switch cell to markdown")).toEqual([
    { type: "insert", after: "c3", kind: "md", source: "typed\n" },
    { type: "delete", cellId: "c3" },
  ]);
  expect(sends(store, "c2", "Switch cell to code")).toEqual([
    { type: "insert", after: "c2", kind: "code", source: "typed\n" },
    { type: "delete", cellId: "c2" },
  ]);
  expect(sends(store, "c2", "Delete cell")).toEqual([{ type: "delete", cellId: "c2" }]);
  expect(sends(store, "c2", "Move cell up")).toEqual([{ type: "move", cellId: "c2", after: null }]);
  expect(sends(store, "c2", "Move cell down")).toEqual([{ type: "move", cellId: "c2", after: "c3" }]);
  expect(sends(store, "c2", "Go to next cell")).toEqual([]);

  const help = listed(store, "c3");
  help.list.find(({ label }) => label === "Show help")!.run();
  expect(help.sent).toEqual([]);
  expect(help.helped).toEqual(["c3"]);
});

test("going to the next cell runs a code cell and focuses the next one", () => {
  const store = storeWith();
  expect(ran(store, "c1", "Run cell and go to next")).toEqual({ sent: [{ type: "run", cellIds: ["c1"] }], focused: ["c2"] });
  expect(ran(store, "c2", "Go to next cell")).toEqual({ sent: [], focused: ["c3"] });
  expect(store.inserting.value).toBeNull();
  const last = ran(store, "c4", "Run cell and go to next");
  const insert: InsertOp = { type: "insert", after: "c4", kind: "code", source: "" };
  expect(last).toEqual({ sent: [{ type: "run", cellIds: ["c4"] }, insert], focused: [] });
  expect(store.inserting.value).toEqual(insert);
  expect(ran(store, "c3", "Run cell")).toEqual({ sent: [{ type: "run", cellIds: ["c3"] }], focused: [] });
});

test("inserts and switches wait for their cell", () => {
  for (const label of ["Insert code cell below", "Insert code cell above", "Switch cell to markdown"]) {
    const store = storeWith();
    const { sent, focused } = ran(store, "c3", label);
    expect(sent[0]?.type).toBe("insert");
    expect(sent[0]).toEqual(store.inserting.value!);
    expect(focused).toEqual([]);
    const waiting = store.inserting.value;
    ran(store, "c3", "Move cell up");
    expect(store.inserting.value).toBe(waiting);
  }
});

test("a delete focuses the next cell, else the one above", () => {
  const store = storeWith();
  expect(ran(store, "c3", "Delete cell").focused).toEqual(["c4"]);
  expect(ran(store, "c4", "Delete cell").focused).toEqual(["c3"]);
  expect(ran(storeWith(snapshot([cell("c1")])), "c1", "Delete cell").focused).toEqual([]);
});

test("run all sends the code cells from the top in one run, without `skip` ones, and needs one to run", () => {
  const skip = { key: "skip", value: null, raw: "skip" };
  const cells = [cell("c1", "md"), cell("c2"), { ...cell("c3"), attrs: [skip] }, cell("c4", "md"), cell("c5")];
  const store = storeWith(snapshot(cells), { type: "cellMoved", cellId: "c5", after: "c1" });
  for (const cellId of ["c2", null]) expect(sends(store, cellId, "Run all cells")).toEqual([{ type: "run", cellIds: ["c5", "c2"] }]);
  applyBroadcast(store, { type: "cellAttrs", cellId: "c5", attrs: [skip] });
  expect(sends(store, null, "Run all cells")).toEqual([{ type: "run", cellIds: ["c2"] }]);
  applyBroadcast(store, { type: "cellAttrs", cellId: "c2", attrs: [skip] });
  expect(labels(listed(store, "c2").list)).not.toContain("Run all cells");
  expect(labels(listed(storeWith(snapshot([cell("c1", "md")])), null).list)).not.toContain("Run all cells");
});

test("nothing is listed before the snapshot or once closed", () => {
  expect(listed(createStore(), null).list).toEqual([]);
  expect(listed(storeWith({ type: "openFailed", message: "/p/a.nb.py could not be read." }), "c3").list).toEqual([]);
});

test("acting on names the code cell's number", () => {
  const store = storeWith();
  expect(actingOn(store, "c3")).toBe("cell 2");
  expect(actingOn(store, "c1")).toBe("cell 1");
  expect(actingOn(store, "c2")).toBe("markdown cell");
  for (const id of [null, "nope"]) expect(actingOn(store, id)).toBeUndefined();
});

test("matching ignores case", () => {
  const list = listed(storeWith(), "c3").list;
  for (const query of ["move", "MOVE"]) expect(labels(matching(list, query))).toEqual(["Move cell up", "Move cell down"]);
  expect(matching(list, "")).toEqual(list);
  expect(matching(list, "zz")).toEqual([]);
});

const key = (k: string, mods: { code?: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean } = {}) => ({
  key: k, code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods,
});

test("keys read as the minibuffer shows them", () => {
  expect(keysOf(key("k", { metaKey: true }), true)).toBe("⌘K");
  expect(keysOf(key("p", { metaKey: true, shiftKey: true }), true)).toBe("⌘⇧P");
  expect(keysOf(key("P", { metaKey: true, shiftKey: true }), true)).toBe("⌘⇧P");
  expect(keysOf(key("Enter", { shiftKey: true }), true)).toBe("⇧↵");
  expect(keysOf(key("Enter", { shiftKey: true }), false)).toBe("⇧↵");
  expect(keysOf(key("k", { ctrlKey: true }), true)).not.toBe("⌘K");
  expect(keysOf(key("k", { ctrlKey: true }), false)).toBe("⌘K");
  expect(keysOf(key("k", { metaKey: true }), false)).not.toBe("⌘K");
  expect(keysOf(key("Enter", { altKey: true, shiftKey: true }), true)).toBeNull();
  expect(keysOf(key("ArrowUp", { metaKey: true, shiftKey: true }), true)).toBe("⌘⇧↑");
  expect(keysOf(key("ArrowDown", { metaKey: true, shiftKey: true }), true)).toBe("⌘⇧↓");
  expect(keysOf(key("Backspace", { ctrlKey: true, shiftKey: true }), false)).toBe("⌘⇧⌫");
  expect(keysOf(key("Enter", { ctrlKey: true }), false)).toBe("⌘↵");
  expect(keysOf(key("Enter", { metaKey: true, shiftKey: true }), true)).toBe("⌘⇧↵");
  expect(keysOf(key("m", { metaKey: true, shiftKey: true }), true)).toBe("⌘⇧M");
  expect(keysOf(key("i", { metaKey: true }), true)).toBe("⌘I");
  expect(keysOf(key("i", { ctrlKey: true }), false)).toBe("⌘I");
});

/** Every key a minibuffer option shows, and ⌘K. */
function allKeys(): string[] {
  const store = storeWith();
  const list = [
    ...listed(store, "c3", () => {}, () => {}).list,
    ...listed(store, "c2", () => {}, () => {}).list,
    sidebarCommand(signal(false)),
    themeCommand(signal("operandi"), { setItem: () => {} }),
  ];
  return ["⌘K", ...list.flatMap(({ keys }) => keys ?? [])];
}

test("every key the minibuffer shows is in DESIGN.md", async () => {
  const design = await Bun.file(new URL("../../../DESIGN.md", import.meta.url)).text();
  const start = design.indexOf("\n## Keys\n");
  expect(start).toBeGreaterThan(-1);
  const end = design.indexOf("\n## ", start + 1);
  const section = design.slice(start, end === -1 ? undefined : end);
  const shownKeys = allKeys();
  expect(shownKeys).toContain("⌘⇧E");
  expect(shownKeys).toContain("⌘I");
  for (const keys of shownKeys) expect(section).toContain(`\`${keys}\``);
});

// Tabs and windows: Chrome, Firefox or Safari acts on these before a page can cancel them.
const KEPT = ["⌘N", "⌘⇧N", "⌘T", "⌘⇧T", "⌘W", "⌘⇧W", "⌘Q", "⌘⇧Q", "⌘⇧P", "⌘Tab", "⌘⇧Tab", "⌘PageUp", "⌘PageDown"];

test("no key the minibuffer shows is one a browser keeps", () => {
  const shownKeys = allKeys();
  expect(shownKeys).toContain("⌘⇧L");
  expect(shownKeys.filter((keys) => KEPT.includes(keys))).toEqual([]);
});

test("a character of another script reads as the Latin letter of its key", () => {
  expect(keysOf(key("л", { code: "KeyK", metaKey: true }), true)).toBe("⌘K");
  expect(keysOf(key("з", { code: "KeyP", metaKey: true, shiftKey: true }), true)).toBe("⌘⇧P");
  expect(keysOf(key("З", { code: "KeyP", metaKey: true, shiftKey: true }), true)).toBe("⌘⇧P");
  expect(keysOf(key("л", { code: "KeyK", ctrlKey: true }), false)).toBe("⌘K");
  expect(keysOf(key("κ", { code: "KeyK", metaKey: true }), true)).toBe("⌘K");
  expect(keysOf(key("ל", { code: "KeyK", metaKey: true }), true)).toBe("⌘K");
  // Arabic (101) types a semicolon, not a letter, on Shift+P, and a damma on Shift+E.
  expect(keysOf(key("؛", { code: "KeyP", ctrlKey: true, shiftKey: true }), false)).toBe("⌘⇧P");
  expect(keysOf(key("ُ", { code: "KeyE", ctrlKey: true, shiftKey: true }), false)).toBe("⌘⇧E");
  expect(keysOf(key("У", { code: "KeyE", metaKey: true, shiftKey: true }), true)).toBe("⌘⇧E");
  expect(keysOf(key("х", { code: "BracketLeft", metaKey: true }), true)).toBe("⌘Х");
});

test("a Latin layout keeps the key it prints", () => {
  expect(keysOf(key("k", { code: "KeyJ", metaKey: true }), true)).toBe("⌘K");
  expect(keysOf(key("q", { code: "KeyA", metaKey: true }), true)).toBe("⌘Q");
  expect(keysOf(key("ğ", { code: "KeyE", metaKey: true }), true)).toBe("⌘Ğ");
  expect(keysOf(key(";", { code: "KeyZ", metaKey: true }), true)).toBe("⌘;");
  expect(keysOf(key(",", { code: "KeyM", ctrlKey: true }), false)).toBe("⌘,");
});
