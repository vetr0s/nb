// What ⌘B does, and which pins the sidebar marks. The `sidebar-files` and `sidebar-packages` scenes check the rest.
import { signal } from "@preact/signals";
import { expect, test } from "bun:test";
import { makeAttr } from "@nb/format";
import { PROTOCOL_VERSION, type CellView } from "@nb/protocol";
import { pinnedPaths, pinsOf, sidebarCommand } from "../src/sidebar.tsx";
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
  expect(pinsOf(store)).toEqual([
    { path: "figures/a.svg", cell: 1, stale: false },
    { path: "b.csv", cell: 3, stale: false },
  ]);
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "synced" }, { cellId: "c4", state: "stale" }] });
  expect(pinsOf(store)).toEqual([
    { path: "figures/a.svg", cell: 1, stale: false },
    { path: "b.csv", cell: 3, stale: true },
  ]);
  applyBroadcast(store, { type: "cellAttrs", cellId: "c1", attrs: [] });
  expect(pinsOf(store)).toEqual([{ path: "b.csv", cell: 3, stale: true }]);
});

test("a file that two cells pin is stale if either pin is", () => {
  const store = createStore();
  const cells = [cell("c1", "code", "a.svg"), cell("c2", "code", "a.svg"), cell("c3", "code", "b.csv")];
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells });
  expect(pinnedPaths(pinsOf(store))).toEqual(new Map([["a.svg", false], ["b.csv", false]]));
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "stale" }, { cellId: "c2", state: "synced" }, { cellId: "c3", state: "synced" }] });
  expect(pinnedPaths(pinsOf(store))).toEqual(new Map([["a.svg", true], ["b.csv", false]]));
  applyBroadcast(store, { type: "pins", cells: [{ cellId: "c1", state: "synced" }, { cellId: "c2", state: "stale" }, { cellId: "c3", state: "synced" }] });
  expect(pinnedPaths(pinsOf(store))).toEqual(new Map([["a.svg", true], ["b.csv", false]]));
});
