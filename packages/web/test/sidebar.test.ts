// What ⌘B does, which pins the sidebar marks, and how the file tree's rows and keys work.
// The `sidebar-files`, `sidebar-packages` and `file-tree` scenes check the rest.
import { signal } from "@preact/signals";
import { expect, test } from "bun:test";
import { isValidElement, type ComponentChildren, type FunctionComponent, type VNode } from "preact";
import { makeAttr } from "@nb/format";
import { PROTOCOL_VERSION, type CellView, type ProjectListing } from "@nb/protocol";
import { Files, pinnedPaths, pinsOf, sidebarCommand, treeMove, treeRows, type TreeRow, type TreeState } from "../src/sidebar.tsx";
import { applyBroadcast, createStore, type Store } from "../src/store.ts";

const PROJECT = "/u/iris";

/** A cell with `pin` on its marker. Null is a bare `pin`, which makeAttr refuses and a file can still have. */
function cell(id: string, kind: CellView["kind"], pin?: string | null): CellView {
  if (pin === undefined) return { id, kind, source: "", attrs: [] };
  const attr = pin === null ? { key: "pin", value: null, raw: "pin" } : makeAttr("pin", pin);
  return { id, kind, source: "", attrs: [makeAttr("hide", null), attr] };
}

test("the command shows or hides the sidebar by ⌘B", () => {
  const open = signal(false);
  const show = sidebarCommand(open);
  expect([show.label, show.keys]).toEqual(["Show sidebar", "⌘B"]);
  show.run();
  expect(open.value).toBe(true);
  const hide = sidebarCommand(open);
  expect([hide.label, hide.keys]).toEqual(["Hide sidebar", "⌘B"]);
  hide.run();
  expect(open.value).toBe(false);
});

test("pins are the pinned code cells, numbered among code cells", () => {
  const store = createStore();
  const cells = [cell("c1", "code", "figures/a.svg"), cell("c2", "md", "m.svg"), cell("c3", "code"), cell("c4", "code", "b.csv"), cell("c5", "code", null)];
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells });
  expect(pinsOf(store, PROJECT)).toStrictEqual([
    { path: "figures/a.svg", cell: 1, state: undefined },
    { path: "b.csv", cell: 3, state: undefined },
  ]);
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "synced" }, { cellId: "c4", state: "stale" }] });
  expect(pinsOf(store, PROJECT)).toStrictEqual([
    { path: "figures/a.svg", cell: 1, state: "synced" },
    { path: "b.csv", cell: 3, state: "stale" },
  ]);
  applyBroadcast(store, { type: "cellAttrs", cellId: "c1", attrs: [] });
  expect(pinsOf(store, PROJECT)).toStrictEqual([{ path: "b.csv", cell: 3, state: "stale" }]);
});

test("a file that two cells pin is stale if either pin is, else synced if either is", () => {
  const store = createStore();
  const cells = [cell("c1", "code", "a.svg"), cell("c2", "code", "a.svg"), cell("c3", "code", "b.csv")];
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells });
  expect(pinnedPaths(pinsOf(store, PROJECT))).toEqual(new Map());
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "stale" }, { cellId: "c2", state: "synced" }, { cellId: "c3", state: "synced" }] });
  expect(pinnedPaths(pinsOf(store, PROJECT))).toEqual(new Map([["a.svg", "stale"], ["b.csv", "synced"]]));
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "synced" }, { cellId: "c2", state: "stale" }, { cellId: "c3", state: "synced" }] });
  expect(pinnedPaths(pinsOf(store, PROJECT))).toEqual(new Map([["a.svg", "stale"], ["b.csv", "synced"]]));
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c2", state: "synced" }] });
  expect(pinnedPaths(pinsOf(store, PROJECT))).toEqual(new Map([["a.svg", "synced"]]));
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "stale" }] });
  expect(pinnedPaths(pinsOf(store, PROJECT))).toEqual(new Map([["a.svg", "stale"]]));
});

test("a folder takes the state of the pins below it", () => {
  const store = createStore();
  const paths = ["figures/a.svg", "figures/b.png", "tables/s.csv", "t.csv", "deep/x/y.csv"];
  const cells = paths.map((path, i) => cell(`c${i + 1}`, "code", path));
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells });
  applyBroadcast(store, {
    type: "pins",
    cells: [{ cellId: "c1", state: "synced" }, { cellId: "c2", state: "stale" }, { cellId: "c3", state: "synced" }, { cellId: "c5", state: "synced" }],
  });
  expect(Object.fromEntries(pinnedPaths(pinsOf(store, PROJECT)))).toStrictEqual({
    "figures/a.svg": "synced",
    "figures/b.png": "stale",
    "tables/s.csv": "synced",
    "deep/x/y.csv": "synced",
    figures: "stale",
    tables: "synced",
    "deep/x": "synced",
    deep: "synced",
  });
});

test("a pin's path is spelled as the listing spells it, as the server reads it so", () => {
  const store = createStore();
  const paths = ["./tables/s.csv", "tables//x/../s2.csv", "/u/iris//tables/s3.csv", "../iris/tables/s4.csv", "a/../../b.svg", ".//./c.png", "../../../d.svg", "/u/p//e.svg"];
  const cells = paths.map((path, i) => cell(`c${i + 1}`, "code", path));
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells });
  const stale = ["c1", "c2", "c3", "c4"].map((cellId) => ({ cellId, state: "stale" as const }));
  applyBroadcast(store, { type: "pins", cells: stale });
  const keys = ["tables/s.csv", "tables/s2.csv", "tables/s3.csv", "tables/s4.csv", "../b.svg", "c.png", "../../d.svg", "../p/e.svg"];
  expect(pinsOf(store, PROJECT).map(({ path }) => path)).toStrictEqual(keys);
  expect(Object.fromEntries(pinnedPaths(pinsOf(store, PROJECT)))).toStrictEqual({
    "tables/s.csv": "stale",
    "tables/s2.csv": "stale",
    "tables/s3.csv": "stale",
    "tables/s4.csv": "stale",
    tables: "stale",
  });
});

const FILES = ["a.nb.py", "data/iris.csv", "notes/2026/june.md", "notes/todo.md", "plots.py"];
const file = (path: string, depth: number): TreeRow => ({ path, name: path.split("/").at(-1) ?? "", depth, expanded: undefined });
const folder = (path: string, depth: number, expanded: boolean): TreeRow => ({ path, name: path.split("/").at(-1) ?? "", depth, expanded });
const NOTES_OPEN = [file("a.nb.py", 0), folder("data", 0, false), folder("notes", 0, true), folder("notes/2026", 1, false), file("notes/todo.md", 1), file("plots.py", 0)];

test("the tree shows a folder's rows only while it and every folder above it are open", () => {
  const closed = [file("a.nb.py", 0), folder("data", 0, false), folder("notes", 0, false), file("plots.py", 0)];
  expect(treeRows(FILES, new Set())).toStrictEqual(closed);
  expect(treeRows(FILES, new Set(["notes"]))).toStrictEqual(NOTES_OPEN);
  expect(treeRows(FILES, new Set(["notes/2026"]))).toStrictEqual(closed);
  expect(treeRows(FILES, new Set(["notes", "notes/2026"]))).toStrictEqual([
    file("a.nb.py", 0), folder("data", 0, false), folder("notes", 0, true), folder("notes/2026", 1, true), file("notes/2026/june.md", 2), file("notes/todo.md", 1), file("plots.py", 0),
  ]);
});

test("folders match by whole names", () => {
  expect(treeRows(["a/b/c.txt", "a/z.txt", "ab/x"], new Set(["a"]))).toStrictEqual([folder("a", 0, true), folder("a/b", 1, false), file("a/z.txt", 1), folder("ab", 0, false)]);
});

test("keys move, open and close as in VS Code", () => {
  const move = (at: number, key: string) => treeMove(NOTES_OPEN, at, key);
  expect([move(0, "ArrowDown"), move(5, "ArrowDown")]).toStrictEqual([{ focus: 1 }, null]);
  expect([move(3, "ArrowUp"), move(0, "ArrowUp")]).toStrictEqual([{ focus: 2 }, null]);
  expect([move(1, "ArrowRight"), move(2, "ArrowRight"), move(4, "ArrowRight")]).toStrictEqual([{ toggle: "data" }, { focus: 3 }, null]);
  expect([move(2, "ArrowLeft"), move(3, "ArrowLeft"), move(4, "ArrowLeft"), move(1, "ArrowLeft"), move(0, "ArrowLeft")]).toStrictEqual([
    { toggle: "notes" }, { focus: 2 }, { focus: 2 }, null, null,
  ]);
  expect([move(1, "Enter"), move(2, "Enter"), move(0, "Enter"), move(5, "Enter")]).toStrictEqual([{ toggle: "data" }, { toggle: "notes" }, { open: "a.nb.py" }, null]);
  expect(move(3, "Home")).toBeNull();
});

type Element = VNode<{
  class?: string;
  children?: ComponentChildren;
  role?: string;
  tabIndex?: number;
  "aria-label"?: string;
  "aria-level"?: number;
  "aria-expanded"?: boolean;
}>;

/** What an element draws inside it: a function component's output, else its children. */
const inside = ({ type, props }: Element): ComponentChildren => (typeof type === "function" ? (type as FunctionComponent)(props) : props.children);

/** Each element that `node` draws, in document order, with its function components drawn too. */
function elementsOf(node: ComponentChildren): Element[] {
  if (Array.isArray(node)) return node.flatMap(elementsOf);
  return isValidElement(node) ? [node as Element, ...elementsOf(inside(node as Element))] : [];
}

function textOf(node: ComponentChildren): string {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return isValidElement(node) ? textOf(inside(node as Element)) : "";
}

const NO_TREE: TreeState = { expanded: new Set(), active: null };

interface Row {
  readonly name: string;
  readonly role: string | undefined;
  readonly level: number | undefined;
  readonly expanded: boolean | undefined;
  readonly tabIndex: number | undefined;
  /** The class and text of each chip in the row. */
  readonly chips: readonly string[];
}

/** The rows of the one tree that Files draws for this listing, store and tree. */
function rowsOf(listing: ProjectListing, store: Store, tree: TreeState): Row[] {
  const trees = elementsOf(Files({ listing, store, project: PROJECT, tree, onTree: () => {} })).filter(({ type, props }) => type === "ul" && props.class === "sidebar-files");
  expect(trees.map(({ props }) => [props.role, props["aria-label"]])).toEqual([["tree", "Files"]]);
  return elementsOf(trees.map(({ props }) => props.children))
    .filter(({ type }) => type === "li")
    .map(({ props }) => {
      const inner = elementsOf(props.children);
      const chips = inner.filter(({ props }) => props.class?.startsWith("chip ")).map(({ props }) => `${props.class}: ${textOf(props.children)}`);
      return { name: textOf(inner[0]), role: props.role, level: props["aria-level"], expanded: props["aria-expanded"], tabIndex: props.tabIndex, chips };
    });
}

test("a row shows its chip, and a closed folder shows its files' chip", () => {
  const store = createStore();
  const cells = [cell("c1", "code"), cell("c2", "code", "data/iris.csv")];
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells });
  const listing = { files: ["a.nb.py", "data/iris.csv"], more: false, dependencies: [] };
  const data = (): Row | undefined => rowsOf(listing, store, NO_TREE)[1];

  expect(rowsOf(listing, store, NO_TREE).map(({ name }) => name)).toEqual(["a.nb.py", "data/"]);
  expect(data()).toMatchObject({ name: "data/", role: "treeitem", level: 1, expanded: false, chips: [] });
  expect(textOf(Files({ listing, store, project: PROJECT, tree: NO_TREE, onTree: () => {} }))).toContain("data/iris.csv ← cell 2");
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c2", state: "synced" }] });
  expect(data()?.chips).toEqual(["chip chip-synced: ● pinned"]);
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c2", state: "stale" }] });
  expect(data()?.chips).toEqual(["chip chip-stale: ◆ stale"]);

  const open = rowsOf(listing, store, { expanded: new Set(["data"]), active: null });
  expect(open.map(({ name }) => name)).toEqual(["a.nb.py", "data/", "iris.csv"]);
  expect(open[1]).toMatchObject({ role: "treeitem", level: 1, expanded: true, chips: [] });
  expect(open[2]).toMatchObject({ role: "treeitem", level: 2, expanded: undefined, chips: ["chip chip-stale: ◆ stale"] });

  applyBroadcast(store, { type: "pins", cells: [] });
  expect(data()?.chips).toEqual([]);
});

test("Tab reaches the last focused row, else the open notebook's, else the first", () => {
  const store = createStore();
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "b.nb.py", version: 0, cells: [] });
  const listing = { files: ["a.csv", "b.nb.py", "data/iris.csv"], more: false, dependencies: [] };
  /** The names of the rows, with each row that Tab reaches in brackets. */
  const stops = (active: string | null): string[] =>
    rowsOf(listing, store, { expanded: new Set(), active }).map(({ name, tabIndex }) => {
      expect([0, -1]).toContain(tabIndex ?? NaN);
      return tabIndex === 0 ? `[${name}]` : name;
    });

  expect(stops(null)).toEqual(["a.csv", "[b.nb.py]", "data/"]);
  expect(stops("data")).toEqual(["a.csv", "b.nb.py", "[data/]"]);
  expect(stops("data/iris.csv")).toEqual(["a.csv", "[b.nb.py]", "data/"]);
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "x.nb.py", version: 0, cells: [] });
  expect(stops(null)).toEqual(["[a.csv]", "b.nb.py", "data/"]);
});
