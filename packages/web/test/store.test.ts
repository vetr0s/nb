// Applying each broadcast to the store. One case per broadcast type, keyed by
// `type`, so a new broadcast without a case fails the typecheck.
import { expect, test } from "bun:test";
import { effect, Signal } from "@preact/signals";
import { PROTOCOL_VERSION, type CellView, type InsertOp, type KernelState, type Output, type ScratchEntry, type ServerBroadcast } from "@nb/protocol";
import { applyBroadcast, createStore, type RunOutput, type Store } from "../src/store.ts";

/** Printed text as the text its scrollback shows, and any other output as it is. */
const printedText = (output: RunOutput): RunOutput | string =>
  output.kind === "printed" ? [...output.scrollback.lines, output.scrollback.line].map((line) => line.map((span) => span.text).join("")).join("\n") : output;

const C1: CellView = { id: "c1", kind: "code", source: "x = 1\n", attrs: [] };
const C2: CellView = { id: "c2", kind: "md", source: "Notes\n", attrs: [] };
const C3: CellView = { id: "c3", kind: "code", source: "print(x)\n", attrs: [{ key: "hide", value: null, raw: "hide" }] };

/** A store that got a snapshot of `cells`, then `messages`. */
function storeWith(messages: readonly ServerBroadcast[] = [], cells: readonly CellView[] = [C1, C2, C3]): Store {
  const store = createStore();
  applyAll(store, [{ type: "snapshot", protocol: PROTOCOL_VERSION, path: "demo.nb.py", version: 0, cells }, ...messages]);
  return store;
}

function applyAll(store: Store, messages: readonly ServerBroadcast[]): void {
  for (const message of messages) applyBroadcast(store, message);
}

const ids = (store: Store): string[] => store.cells.value.map((cell) => cell.id);
const started = (cellId: string, seq: number, source = "x = 1\n"): ServerBroadcast => ({ type: "runStarted", cellId, seq, source });
const VARS = [{ name: "x", type: "int", summary: "1" }];
const entry = (id: string): ScratchEntry => ({ id, source: "x + 1\n", at: 1781190000000 });

const cases: Record<ServerBroadcast["type"], readonly [string, () => void]> = {
  snapshot: [
    "snapshot sets the path, the cells, the version and the environment",
    () => {
      const store = createStore();
      applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "demo.nb.py", version: 2, cells: [C1, C2], env: { tool: "uv", python: "3.12" } });
      expect(store.path.value).toBe("demo.nb.py");
      expect(store.cells.value).toEqual([C1, C2]);
      expect(store.cells.value[0]).toBe(C1);
      expect(store.version.value).toBe(2);
      expect(store.env.value).toEqual({ tool: "uv", python: "3.12" });
      applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "demo.nb.py", version: 3, cells: [C1, C2] });
      expect(store.version.value).toBe(3);
      expect(store.env.value).toBeNull();
    },
  ],
  cellEdited: [
    "cellEdited replaces one cell's source",
    () => {
      const store = storeWith([{ type: "cellEdited", cellId: "c1", source: "x = 2\n" }]);
      expect(store.cells.value).toEqual([{ ...C1, source: "x = 2\n" }, C2, C3]);
      expect(store.cells.value[1]).toBe(C2);
      expect(store.cells.value[2]).toBe(C3);
    },
  ],
  cellAttrs: [
    "cellAttrs replaces one cell's attributes",
    () => {
      const attrs = [{ key: "pin", value: "a.svg", raw: 'pin="a.svg"' }];
      const store = storeWith([{ type: "cellAttrs", cellId: "c3", attrs }]);
      expect(store.cells.value).toEqual([C1, C2, { ...C3, attrs }]);
      expect(store.cells.value[0]).toBe(C1);
    },
  ],
  cellInserted: [
    "cellInserted puts the cell after its anchor, or first for null",
    () => {
      const c4: CellView = { id: "c4", kind: "code", source: "", attrs: [] };
      const store = storeWith([{ type: "cellInserted", after: "c1", cell: c4 }]);
      expect(ids(store)).toEqual(["c1", "c4", "c2", "c3"]);
      expect(store.cells.value[1]).toBe(c4);
      applyBroadcast(store, { type: "cellInserted", after: null, cell: { id: "c5", kind: "md", source: "Title\n", attrs: [] } });
      expect(ids(store)).toEqual(["c5", "c1", "c4", "c2", "c3"]);
    },
  ],
  cellMoved: [
    "cellMoved moves the cell after its anchor, or first for null",
    () => {
      const store = storeWith([{ type: "cellMoved", cellId: "c3", after: null }]);
      expect(ids(store)).toEqual(["c3", "c1", "c2"]);
      applyBroadcast(store, { type: "cellMoved", cellId: "c3", after: "c1" });
      expect(ids(store)).toEqual(["c1", "c3", "c2"]);
      expect(store.cells.value[1]).toBe(C3);
    },
  ],
  cellDeleted: [
    "cellDeleted removes the cell with its run, vars, freshness and conflict",
    () => {
      const store = storeWith(
        ["c1", "c3"].flatMap((cellId): ServerBroadcast[] => [
          started(cellId, cellId === "c1" ? 1 : 2),
          { type: "vars", cellId, vars: VARS },
          { type: "conflict", cellId, message: "Keep one." },
        ]),
      );
      applyBroadcast(store, { type: "freshness", cells: [{ cellId: "c1", state: "stale" }, { cellId: "c3", state: "order" }] });
      applyBroadcast(store, { type: "cellDeleted", cellId: "c1" });
      expect(ids(store)).toEqual(["c2", "c3"]);
      expect([...store.runs.value.keys()]).toEqual(["c3"]);
      expect([...store.vars.value.keys()]).toEqual(["c3"]);
      expect([...store.freshness.value.keys()]).toEqual(["c3"]);
      expect([...store.conflicts.value.keys()]).toEqual(["c3"]);
    },
  ],
  runStarted: [
    "runStarted starts an empty run of its code that replaces the cell's last one, and keeps its vars",
    () => {
      const store = storeWith([
        started("c1", 6),
        { type: "output", cellId: "c1", seq: 6, output: { kind: "stream", name: "stdout", text: "6\n" } },
        { type: "vars", cellId: "c1", vars: VARS },
      ]);
      applyBroadcast(store, started("c1", 7, "x = 2\n")); // the cell may have other code by now
      expect(store.runs.value.get("c1")).toEqual({ seq: 7, source: "x = 2\n", outputs: [] });
      expect(store.vars.value.get("c1")).toBe(VARS); // the kernel sends only those that changed
    },
  ],
  output: [
    "output appends to the run with its seq",
    () => {
      const first: ServerBroadcast = { type: "output", cellId: "c1", seq: 7, output: { kind: "stream", name: "stdout", text: "a\n" } };
      const result: RunOutput = { kind: "result", data: [{ mime: "text/plain", text: "2" }] };
      const store = storeWith([started("c1", 7), first, { type: "output", cellId: "c1", seq: 7, output: result }]);
      expect(store.runs.value.get("c1")?.outputs.map(printedText)).toEqual(["a\n", result]);
      expect(store.runs.value.get("c1")?.outputs[1]).toBe(result);
    },
  ],
  runFinished: [
    "runFinished ends the run with its seq and keeps unrecorded",
    () => {
      const finished: ServerBroadcast = { type: "runFinished", cellId: "c1", seq: 7, status: "ok", reads: ["data/iris.csv"], unrecorded: "The cell's run was not fully recorded." };
      const store = storeWith([started("c1", 7), finished]);
      expect(store.runs.value.get("c1")).toEqual({ seq: 7, source: "x = 1\n", outputs: [], finished });
      expect(store.runs.value.get("c1")?.finished).toBe(finished);
    },
  ],
  vars: [
    "vars sets a cell's variables",
    () => {
      const store = storeWith([started("c1", 7), { type: "vars", cellId: "c1", vars: VARS }]);
      expect(store.vars.value.get("c1")).toBe(VARS);
    },
  ],
  freshness: [
    "freshness sets the listed cells and fresh removes one",
    () => {
      const store = storeWith([{ type: "freshness", cells: [{ cellId: "c1", state: "stale" }, { cellId: "c3", state: "order" }] }]);
      expect(Object.fromEntries(store.freshness.value)).toEqual({ c1: "stale", c3: "order" });
      applyBroadcast(store, { type: "freshness", cells: [{ cellId: "c1", state: "fresh" }] });
      expect(Object.fromEntries(store.freshness.value)).toEqual({ c3: "order" });
    },
  ],
  pins: [
    "pins replaces the states of all pins",
    () => {
      const store = storeWith([{ type: "pins", cells: [{ cellId: "c1", state: "stale" }, { cellId: "c3", state: "synced" }] }]);
      expect(Object.fromEntries(store.pins.value)).toEqual({ c1: "stale", c3: "synced" });
      applyBroadcast(store, { type: "pins", cells: [{ cellId: "c3", state: "stale" }] });
      expect(Object.fromEntries(store.pins.value)).toEqual({ c3: "stale" });
    },
  ],
  kernel: [
    "kernel keeps its message, and drops all vars unless idle or busy",
    () => {
      const states: Record<KernelState, number> = { idle: 1, busy: 1, starting: 0, stopped: 0, dead: 0 };
      for (const [state, kept] of Object.entries(states) as [KernelState, number][]) {
        const kernel: ServerBroadcast = { type: "kernel", state, message: "The kernel was restarted." };
        const store = storeWith([started("c1", 7), { type: "vars", cellId: "c1", vars: VARS }, kernel]);
        expect({ state, kernel: store.kernel.value, vars: store.vars.value.size }).toEqual({ state, kernel, vars: kept });
      }
    },
  ],
  conflict: [
    "conflict sets the cell's message",
    () => {
      const store = storeWith([{ type: "conflict", cellId: "c3", message: "Keep one and delete the other." }]);
      expect(Object.fromEntries(store.conflicts.value)).toEqual({ c3: "Keep one and delete the other." });
    },
  ],
  save: [
    "save sets and clears the error",
    () => {
      const store = storeWith([{ type: "save", error: "The notebook could not be saved." }]);
      expect(store.saveError.value).toBe("The notebook could not be saved.");
      applyBroadcast(store, { type: "save", error: null });
      expect(store.saveError.value).toBeNull();
    },
  ],
  install: [
    "install keeps the latest broadcast per package",
    () => {
      const numpy: ServerBroadcast = { type: "install", package: "numpy", state: "installing", message: "Installing numpy." };
      const done: ServerBroadcast = { type: "install", package: "pyyaml", state: "installed", message: "Installed pyyaml." };
      const store = storeWith([{ type: "install", package: "pyyaml", state: "installing", message: "Installing pyyaml." }, numpy, done]);
      expect(Object.fromEntries(store.installs.value)).toEqual({ pyyaml: done, numpy });
      expect(store.installs.value.get("pyyaml")).toBe(done);
    },
  ],
  scratch: [
    "scratch adds entries, and a snapshot keeps them",
    () => {
      const store = storeWith([{ type: "scratch", entries: [entry("c4"), entry("c5")] }]);
      applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "demo.nb.py", version: 1, cells: [C1] });
      expect(store.scratch.value).toEqual([entry("c4"), entry("c5")]);
      applyBroadcast(store, { type: "scratch", entries: [entry("c6")] });
      expect(store.scratch.value).toEqual([entry("c4"), entry("c5"), entry("c6")]);
    },
  ],
  scratchRemoved: [
    "scratchRemoved takes one entry away",
    () => {
      const store = storeWith([{ type: "scratch", entries: [entry("c4"), entry("c5")] }, { type: "scratchRemoved", entryId: "c4" }]);
      expect(store.scratch.value).toEqual([entry("c5")]);
    },
  ],
  terms: [
    "terms replaces the count of connected CLI clients",
    () => {
      const store = storeWith();
      expect(store.terms.value).toBe(0);
      applyAll(store, [{ type: "terms", count: 2 }, { type: "terms", count: 1 }]);
      expect(store.terms.value).toBe(1);
    },
  ],
  openFailed: [
    "openFailed sets the closed message",
    () => {
      const store = createStore();
      applyBroadcast(store, { type: "openFailed", message: "/p/a.nb.py could not be read." });
      expect(store.closed.value).toBe("/p/a.nb.py could not be read.");
    },
  ],
  rejected: [
    "rejected keeps the latest rejection",
    () => {
      const latest: ServerBroadcast = { type: "rejected", op: { type: "run", cellIds: ["c2"] }, message: "Cell c2 is markdown." };
      const store = storeWith([{ type: "rejected", op: { type: "delete", cellId: "c9" }, message: "Cell c9 no longer exists." }, latest]);
      expect(store.rejected.value).toBe(latest);
    },
  ],
  history: [
    "history keeps the latest answer",
    () => {
      const version = { seq: 1, at: 1781190000000, source: "x = 1\n", outputs: [{ kind: "stream", name: "stdout", text: "1\n" }] } as const;
      const latest: ServerBroadcast = { type: "history", cellId: "c3", versions: [] };
      const store = storeWith([{ type: "history", cellId: "c1", versions: [version] }]);
      expect(store.history.value).toEqual({ type: "history", cellId: "c1", versions: [version] });
      applyBroadcast(store, latest);
      expect(store.history.value).toBe(latest);
    },
  ],
  fileHistory: [
    "fileHistory keeps the latest answer",
    () => {
      const latest: ServerBroadcast = { type: "fileHistory", versions: [] };
      const store = storeWith([{ type: "fileHistory", versions: [{ id: 3, at: 1781190000000 }] }]);
      expect(store.fileHistory.value).toEqual({ type: "fileHistory", versions: [{ id: 3, at: 1781190000000 }] });
      applyBroadcast(store, latest);
      expect(store.fileHistory.value).toBe(latest);
    },
  ],
  joined: [
    "joined changes nothing",
    () => {
      const store = storeWith([started("c1", 7), { type: "freshness", cells: [{ cellId: "c1", state: "stale" }] }]);
      const values = (): unknown[] => Object.values(store).map((value: unknown) => (value instanceof Signal ? value.value : value));
      const before = values();
      applyBroadcast(store, { type: "joined" });
      expect(values()).toEqual(before);
    },
  ],
  globals: [
    "globals changes nothing, as the page never asks for them",
    () => {
      const store = storeWith([started("c1", 7), { type: "vars", cellId: "c1", vars: VARS }]);
      const values = (): unknown[] => Object.values(store).map((value: unknown) => (value instanceof Signal ? value.value : value));
      const before = values();
      applyBroadcast(store, { type: "globals", globals: [{ name: "x", type: "int" }] });
      expect(values()).toEqual(before);
    },
  ],
  complete: [
    "complete answers are kept for the editor that asked",
    () => {
      const rejected: ServerBroadcast = { type: "rejected", op: { type: "run", cellIds: ["c1"] }, message: "No." };
      const store = storeWith([started("c1", 7), rejected]);
      const [cells, runs] = [store.cells.value, store.runs.value];
      const answer: ServerBroadcast = { type: "complete", reqId: 3, matches: ["petal_length"], start: 3, end: 5 };
      applyBroadcast(store, answer);
      expect(store.completion.value).toBe(answer);
      expect([store.cells.value, store.runs.value, store.rejected.value]).toEqual([cells, runs, rejected]);
      expect(store.help.value).toBeNull();
    },
  ],
  inspect: [
    "inspect answers are kept for the editor that asked",
    () => {
      const store = storeWith([started("c1", 7)]);
      const [cells, runs] = [store.cells.value, store.runs.value];
      const answer: ServerBroadcast = { type: "inspect", reqId: 4, text: "f(x)\n\nDoc." };
      applyBroadcast(store, answer);
      expect(store.help.value).toBe(answer);
      expect([store.cells.value, store.runs.value, store.rejected.value]).toEqual([cells, runs, null]);
      expect(store.completion.value).toBeNull();
    },
  ],
};

for (const [name, check] of Object.values(cases)) test(name, check);

test("a run that fails with the offer of a package just installed shows the offer again, not how the install went", () => {
  const offer = (pkg: string): Output => ({
    kind: "error", ename: "ModuleNotFoundError", evalue: "No module named 'x'", traceback: [], install: { package: pkg, message: `Install ${pkg}.` },
  });
  const installed: ServerBroadcast = { type: "install", package: "setuptools", state: "installed", message: "Installed setuptools." };
  const installing: ServerBroadcast = { type: "install", package: "numpy", state: "installing", message: "Installing numpy." };
  const failed: ServerBroadcast = { type: "install", package: "pyyaml", state: "failed", message: "pyyaml could not be installed." };
  const store = storeWith([installed, installing, failed, started("c1", 7)]);
  // Another package's offer, and messages of a run the store doesn't show, keep it.
  applyAll(store, [{ type: "output", cellId: "c1", seq: 7, output: offer("pillow") }, { type: "output", cellId: "c1", seq: 6, output: offer("setuptools") }]);
  expect(Object.fromEntries(store.installs.value)).toEqual({ setuptools: installed, numpy: installing, pyyaml: failed });
  // One still going, and one that failed, say more than the offer.
  for (const pkg of ["setuptools", "numpy", "pyyaml"]) applyBroadcast(store, { type: "output", cellId: "c1", seq: 7, output: offer(pkg) });
  expect(Object.fromEntries(store.installs.value)).toEqual({ numpy: installing, pyyaml: failed });
});

test("neighbouring pieces of printed text are one output", () => {
  const result: Output = { kind: "result", data: [{ mime: "text/plain", text: "2" }] };
  const printed = (text: string): Output => ({ kind: "stream", name: "stdout", text });
  const store = storeWith([started("c1", 7)]);
  const firsts: unknown[] = [];
  for (const output of [printed("a\n"), printed("\u001b[31mb\u001b[0m\n"), result, printed("c\n")]) {
    applyBroadcast(store, { type: "output", cellId: "c1", seq: 7, output });
    firsts.push(store.runs.value.get("c1")?.outputs[0]);
  }
  expect(store.runs.value.get("c1")?.outputs.map(printedText)).toEqual(["a\nb\n", result, "c\n"]);
  expect(store.runs.value.get("c1")?.outputs[1]).toBe(result); // a new object would load its data again
  expect(firsts[1]).not.toBe(firsts[0]); // the same object would look unchanged
  expect(firsts[3]).toBe(firsts[2]);
});

test("run messages for a markdown or unknown cell change nothing", () => {
  const store = storeWith();
  for (const cellId of ["c2", "c9"]) {
    applyAll(store, [
      started(cellId, 7),
      { type: "output", cellId, seq: 7, output: { kind: "stream", name: "stdout", text: "a\n" } },
      { type: "vars", cellId, vars: VARS },
      { type: "runFinished", cellId, seq: 7, status: "ok", reads: [] },
    ]);
  }
  expect(store.runs.value.size).toBe(0);
  expect(store.vars.value.size).toBe(0);
});

test("output and runFinished for a seq the client never saw start change nothing, nor vars for a cell with no run", () => {
  const store = storeWith([started("c1", 7)]);
  const run = store.runs.value.get("c1");
  applyAll(store, [
    { type: "output", cellId: "c1", seq: 6, output: { kind: "stream", name: "stdout", text: "a\n" } },
    { type: "runFinished", cellId: "c1", seq: 6, status: "ok", reads: [] },
  ]);
  expect(store.runs.value.get("c1")).toBe(run);
  expect(run).toEqual({ seq: 7, source: "x = 1\n", outputs: [] });
  applyBroadcast(store, { type: "vars", cellId: "c3", vars: VARS });
  expect(store.vars.value.size).toBe(0);
});

test("a snapshot drops the run and vars of a cell it turns into markdown, and everything of a cell it removes", () => {
  const messages = ["c1", "c3"].flatMap((cellId, i): ServerBroadcast[] => [
    started(cellId, i + 1),
    { type: "vars", cellId, vars: VARS },
    { type: "conflict", cellId, message: "Keep one." },
  ]);
  const store = storeWith([...messages, { type: "freshness", cells: [{ cellId: "c1", state: "stale" }, { cellId: "c3", state: "stale" }] }]);
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "demo.nb.py", version: 1, cells: [{ ...C1, kind: "md" }, C2, C3] });
  expect([...store.runs.value.keys()]).toEqual(["c3"]);
  expect([...store.vars.value.keys()]).toEqual(["c3"]);
  expect([...store.freshness.value.keys()]).toEqual(["c1", "c3"]);
  expect([...store.conflicts.value.keys()]).toEqual(["c1", "c3"]);

  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "demo.nb.py", version: 2, cells: [C2, C3] });
  expect([...store.runs.value.keys()]).toEqual(["c3"]);
  expect([...store.vars.value.keys()]).toEqual(["c3"]);
  expect([...store.freshness.value.keys()]).toEqual(["c3"]);
  expect([...store.conflicts.value.keys()]).toEqual(["c3"]);
});

const INSERT: InsertOp = { type: "insert", after: "c1", kind: "code", source: "" };
const inserted = (id: string, after: string | null, kind: CellView["kind"], source: string): ServerBroadcast => ({
  type: "cellInserted", after, cell: { id, kind, source, attrs: [] },
});

test("a cell command's insert gives its cell focus", () => {
  const store = storeWith();
  store.inserting.value = INSERT;
  // As another client's inserts look.
  applyAll(store, [inserted("c4", "c1", "md", ""), inserted("c5", "c1", "code", "x\n"), inserted("c6", null, "code", "")]);
  expect(store.focus.value).toBeNull();
  expect(store.inserting.value).toBe(INSERT);

  const seen: [string[], string | null][] = [];
  const stop = effect(() => void seen.push([ids(store), store.focus.value]));
  applyBroadcast(store, inserted("c7", "c1", "code", ""));
  stop();
  expect(seen.slice(1)).toEqual([[["c6", "c1", "c7", "c5", "c4", "c2", "c3"], "c7"]]);
  expect(store.inserting.value).toBeNull();
});

test("a refused insert stops waiting", () => {
  const store = storeWith();
  store.inserting.value = INSERT;
  applyBroadcast(store, { type: "rejected", op: { type: "delete", cellId: "c9" }, message: "Cell c9 no longer exists." });
  expect(store.inserting.value).toBe(INSERT);
  applyBroadcast(store, { type: "rejected", op: INSERT, message: "The notebook can't be saved." });
  expect(store.inserting.value).toBeNull();
  applyBroadcast(store, inserted("c4", "c1", "code", ""));
  expect(store.focus.value).toBeNull();
});
