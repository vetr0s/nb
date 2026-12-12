// What ⌘B does, and which pins the sidebar marks. The `sidebar-files` and `sidebar-packages` scenes check the rest.
import { signal } from "@preact/signals";
import { expect, test } from "bun:test";
import { isValidElement, type ComponentChildren, type FunctionComponent, type VNode } from "preact";
import { makeAttr } from "@nb/format";
import { PROTOCOL_VERSION, type CellView } from "@nb/protocol";
import { Files, pinnedPaths, pinsOf, sidebarCommand } from "../src/sidebar.tsx";
import { applyBroadcast, createStore } from "../src/store.ts";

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
  expect(pinsOf(store)).toStrictEqual([
    { path: "figures/a.svg", cell: 1, state: undefined },
    { path: "b.csv", cell: 3, state: undefined },
  ]);
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "synced" }, { cellId: "c4", state: "stale" }] });
  expect(pinsOf(store)).toStrictEqual([
    { path: "figures/a.svg", cell: 1, state: "synced" },
    { path: "b.csv", cell: 3, state: "stale" },
  ]);
  applyBroadcast(store, { type: "cellAttrs", cellId: "c1", attrs: [] });
  expect(pinsOf(store)).toStrictEqual([{ path: "b.csv", cell: 3, state: "stale" }]);
});

test("a file that two cells pin is stale if either pin is, else synced if either is", () => {
  const store = createStore();
  const cells = [cell("c1", "code", "a.svg"), cell("c2", "code", "a.svg"), cell("c3", "code", "b.csv")];
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells });
  expect(pinnedPaths(pinsOf(store))).toEqual(new Map());
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "stale" }, { cellId: "c2", state: "synced" }, { cellId: "c3", state: "synced" }] });
  expect(pinnedPaths(pinsOf(store))).toEqual(new Map([["a.svg", "stale"], ["b.csv", "synced"]]));
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "synced" }, { cellId: "c2", state: "stale" }, { cellId: "c3", state: "synced" }] });
  expect(pinnedPaths(pinsOf(store))).toEqual(new Map([["a.svg", "stale"], ["b.csv", "synced"]]));
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c2", state: "synced" }] });
  expect(pinnedPaths(pinsOf(store))).toEqual(new Map([["a.svg", "synced"]]));
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "stale" }] });
  expect(pinnedPaths(pinsOf(store))).toEqual(new Map([["a.svg", "stale"]]));
});

type Element = VNode<{ class?: string; children?: ComponentChildren }>;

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

test("a file row shows no chip until a pin of it has a state", () => {
  const store = createStore();
  const cells = [cell("c1", "code"), cell("c2", "code", "data/iris.csv")];
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells });
  const listing = { files: ["a.nb.py", "data/iris.csv"], more: false, dependencies: [] };
  /** The class and text of each chip in the row of data/iris.csv. */
  const chips = (): string[] => {
    const rows = elementsOf(Files({ listing, store })).filter(({ type, props }) => type === "ul" && props.class === "sidebar-files");
    const row = elementsOf(rows.map(({ props }) => props.children)).find(({ type, props }) => type === "li" && textOf(props.children).startsWith("data/iris.csv"));
    expect(row).toBeDefined();
    return elementsOf(row?.props.children).filter(({ props }) => props.class?.startsWith("chip ")).map(({ props }) => `${props.class}: ${textOf(props.children)}`);
  };

  expect(chips()).toEqual([]);
  expect(textOf(Files({ listing, store }))).toContain("data/iris.csv ← cell 2");
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c2", state: "synced" }] });
  expect(chips()).toEqual(["chip chip-synced: ● pinned"]);
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c2", state: "stale" }] });
  expect(chips()).toEqual(["chip chip-stale: ◆ stale"]);
  applyBroadcast(store, { type: "pins", cells: [] });
  expect(chips()).toEqual([]);
});
