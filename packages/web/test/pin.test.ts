// The path that the pin dialog offers for a cell without a pin. The scenes check the rest of the dialog.
import { expect, test } from "bun:test";
import { makeAttr } from "@nb/format";
import { PROTOCOL_VERSION, type CellView } from "@nb/protocol";
import { firstPath } from "../src/pin.tsx";
import { applyBroadcast, createStore } from "../src/store.ts";

function cell(id: string, kind: CellView["kind"], pin?: string): CellView {
  return { id, kind, source: "", attrs: pin === undefined ? [] : [makeAttr("hide", null), makeAttr("pin", pin)] };
}

/** The default for the second of four code cells, the others of which are pinned to these. */
function secondDefault(format: string, first?: string, third?: string, fourth?: string): string {
  const store = createStore();
  const cells = [
    cell("c1", "code", first), cell("m1", "md", "figures/cell-2.svg"), cell("c2", "code"), cell("c3", "code", third), cell("c4", "code", fourth),
  ];
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells });
  return firstPath(store, "c2", format);
}

test("the default path has the cell's number among the code cells", () => {
  expect(secondDefault("svg")).toBe("figures/cell-2.svg");
  expect(secondDefault("png", "figures/cell-1.png", "figures/cell-3.png")).toBe("figures/cell-2.png");
  expect(secondDefault("csv")).toBe("tables/cell-2.csv");
});

test("the default path counts up past the names that other cells are pinned to", () => {
  for (const taken of ["figures/cell-2.svg", "figures/cell-2.png", "figures/cell-2.PDF", "./figures/cell-2.svg", "a/../figures/cell-2.svg", "figures//cell-2.svg", "a/..//figures///cell-2.svg"]) {
    expect(secondDefault("svg", undefined, taken)).toBe("figures/cell-3.svg");
  }
  expect(secondDefault("csv", undefined, "tables/cell-2.csv")).toBe("tables/cell-3.csv");
  expect(secondDefault("svg", "figures/cell-4.svg", "figures/cell-2.png", "figures/cell-3.pdf")).toBe("figures/cell-5.svg");
});

test("a pin in another folder or with a longer name takes no name", () => {
  for (const other of ["cell-2.svg", "tables/cell-2.svg", "a/figures/cell-2.svg", "figures/cell-20.svg", "figures/cell-2.old.svg"]) {
    expect(secondDefault("svg", undefined, other)).toBe("figures/cell-2.svg");
  }
  expect(secondDefault("csv", undefined, "figures/cell-2.csv")).toBe("tables/cell-2.csv");
});
