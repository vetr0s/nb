// What the mode line and the echo area show for a notebook. The scenes check how that looks.
import { expect, test } from "bun:test";
import type { ComponentChildren, VNode } from "preact";
import { PROTOCOL_VERSION, type CellView, type KernelState, type PythonEnv, type ServerBroadcast } from "@nb/protocol";
import { leftSegments, notices, rightSegments } from "../src/status.tsx";
import { applyBroadcast, createStore, type Store } from "../src/store.ts";

const PROJECT = "/home/me/scratch-iris";
const cell = (id: string, kind: CellView["kind"] = "code"): CellView => ({ id, kind, source: "", attrs: [] });
/** c1, c3 and c4 are the code cells 1, 2 and 3. */
const CELLS = [cell("c1"), cell("c2", "md"), cell("c3"), cell("c4")];

const snapshot = (version = 0, env?: PythonEnv, cells = CELLS): ServerBroadcast => ({
  type: "snapshot", protocol: PROTOCOL_VERSION, path: "notes/a.nb.py", version, cells, ...(env === undefined ? {} : { env }),
});
const started = (cellId: string, seq: number): ServerBroadcast => ({ type: "runStarted", cellId, seq, source: "" });
const finished = (cellId: string, seq: number, unrecorded?: string): ServerBroadcast => ({
  type: "runFinished", cellId, seq, status: "ok", reads: [], ...(unrecorded === undefined ? {} : { unrecorded }),
});
const kernel = (state: KernelState, message?: string): ServerBroadcast => ({ type: "kernel", state, ...(message === undefined ? {} : { message }) });
const deleted = (cellId: string): ServerBroadcast => ({ type: "cellDeleted", cellId });

function apply(store: Store, ...messages: readonly ServerBroadcast[]): void {
  for (const message of messages) applyBroadcast(store, message);
}

/** A store that got a snapshot of CELLS, then `messages`. */
function storeWith(...messages: readonly ServerBroadcast[]): Store {
  const store = createStore();
  apply(store, snapshot(), ...messages);
  return store;
}

test("before a snapshot, the line has only nb and the theme", () => {
  const store = createStore();
  for (const messages of [[], [{ type: "openFailed", message: "/p/a.nb.py could not be read." }]] as const) {
    apply(store, ...messages);
    expect(leftSegments(store, PROJECT)).toEqual(["nb"]);
    expect(rightSegments(store, "operandi")).toEqual(["☀ operandi"]);
  }
});

test("the path starts with the project folder's name", () => {
  for (const project of [PROJECT, `${PROJECT}/`]) expect(leftSegments(storeWith(), project)).toEqual(["nb", "scratch-iris/notes/a.nb.py"]);
});

test("the history segment names its cell", () => {
  const store = storeWith(started("c1", 1));
  expect(leftSegments(store, PROJECT, "c3")).toEqual(["nb", "scratch-iris/notes/a.nb.py", "history · cell 2", "● 1 fresh"]);
  expect(leftSegments(store, PROJECT, null)).toEqual(["nb", "scratch-iris/notes/a.nb.py", "● 1 fresh"]);
  expect(leftSegments(store, PROJECT)).toEqual(["nb", "scratch-iris/notes/a.nb.py", "● 1 fresh"]);
});

test("freshness counts the code cells that have run, and leaves out zeros", () => {
  const freshness = (store: Store): unknown => leftSegments(store, PROJECT)[2];
  expect(freshness(storeWith())).toBeUndefined();
  const store = storeWith(started("c1", 1), finished("c1", 1), started("c2", 2));
  expect(freshness(store)).toBe("● 1 fresh");
  apply(store, started("c3", 3), started("c4", 4));
  expect(freshness(store)).toBe("● 3 fresh");
  apply(store, { type: "freshness", cells: [{ cellId: "c1", state: "stale" }, { cellId: "c4", state: "order" }] });
  expect(freshness(store)).toBe("● 1 fresh ◆ 1 stale ◆ 1 order");
  apply(store, { type: "freshness", cells: [{ cellId: "c3", state: "order" }] });
  expect(freshness(store)).toBe("◆ 1 stale ◆ 2 order");
  expect(freshness(storeWith({ type: "freshness", cells: [{ cellId: "c1", state: "order" }] }))).toBeUndefined();
});

test("pins are counted, with the stale ones", () => {
  const pin = [{ key: "pin", value: "a.svg", raw: "pin=a.svg" }];
  const pinned = (...ids: string[]): CellView[] => CELLS.map((c) => (ids.includes(c.id) ? { ...c, attrs: pin } : c));
  const segments = (store: Store): unknown => leftSegments(store, PROJECT).slice(2);
  const store = storeWith(snapshot(0, undefined, pinned("c1", "c2"))); // a pin on markdown doesn't count
  expect(segments(store)).toEqual(["⌖ 1 pin"]); // though no cell has run
  apply(store, { type: "pins", cells: [{ cellId: "c1", state: "stale" }] }, started("c1", 1));
  expect(segments(store)).toEqual(["● 1 fresh", "⌖ 1 pin · 1 stale"]);
  apply(store, snapshot(0, undefined, pinned("c1", "c3", "c4")));
  expect(segments(store)).toEqual(["● 1 fresh", "⌖ 3 pins · 1 stale"]);
  apply(store, { type: "pins", cells: [{ cellId: "c1", state: "synced" }] });
  expect(segments(store)).toEqual(["● 1 fresh", "⌖ 3 pins"]);
});

test("a pin that wasn't written names its cell", () => {
  const why = "nb can't pin to a.txt. Pin to a .svg, .png, .pdf or .csv file.";
  const unwritten: ServerBroadcast = { type: "runFinished", cellId: "c3", seq: 1, status: "ok", reads: [], unrecorded: FULL, pinError: why };
  const store = storeWith(kernel("busy"), started("c3", 1), unwritten, kernel("idle"));
  expect(notices(store)).toEqual([`cell 2 · ${FULL}`, `cell 2 · ${why}`]);
  apply(store, kernel("busy"), started("c1", 2), finished("c1", 2), kernel("idle"));
  expect(notices(store)).toHaveLength(2);
  apply(store, started("c3", 3));
  expect(notices(store)).toEqual([]);
});

/** A segment's text, without that of components in it. */
function text(segment: ComponentChildren): string {
  if (Array.isArray(segment)) return segment.map(text).join("");
  return typeof segment === "string" ? segment : text((segment as VNode<{ children: ComponentChildren }>).props.children);
}

test("following shows once the file changed outside nb", () => {
  const store = storeWith();
  expect(rightSegments(store, "operandi")).toEqual(["☀ operandi"]);
  apply(store, snapshot(1));
  expect(rightSegments(store, "operandi").map(text)).toEqual(["⌁ following editor", "☀ operandi"]);
});

test("the environment shows its tool and Python", () => {
  const store = createStore();
  apply(store, snapshot(0, { tool: "uv", python: "3.12" }));
  expect(rightSegments(store, "operandi")).toEqual(["uv · py3.12", "☀ operandi"]);
  expect(rightSegments(storeWith(), "operandi")).toEqual(["☀ operandi"]);
});

test("the kernel segment shows the state, until the page is closed", () => {
  for (const state of ["starting", "idle", "stopped", "dead"] as const) {
    const store = storeWith(kernel(state));
    expect(rightSegments(store, "operandi")).toEqual([state, "☀ operandi"]);
    store.closed.value = "Lost the connection to the nb server.";
    expect(rightSegments(store, "operandi")).toEqual(["☀ operandi"]);
  }
});

test("the terms segment counts connected CLI clients after the kernel, leaves out zero, and goes when the page is closed", () => {
  const store = storeWith(kernel("idle"));
  expect(rightSegments(store, "operandi")).toEqual(["idle", "☀ operandi"]);
  apply(store, { type: "terms", count: 1 });
  expect(rightSegments(store, "operandi").map(text)).toEqual(["idle", "⇄ 1 term", "☀ operandi"]);
  apply(store, { type: "terms", count: 2 });
  expect(rightSegments(store, "operandi").map(text)).toEqual(["idle", "⇄ 2 terms", "☀ operandi"]);
  apply(store, { type: "terms", count: 0 });
  expect(rightSegments(store, "operandi")).toEqual(["idle", "☀ operandi"]);
  apply(store, { type: "terms", count: 1 });
  store.closed.value = "Lost the connection to the nb server.";
  expect(rightSegments(store, "operandi")).toEqual(["☀ operandi"]);
});

test("the theme has its glyph", () => {
  expect(rightSegments(storeWith(), "operandi")).toEqual(["☀ operandi"]);
  expect(rightSegments(storeWith(), "vivendi")).toEqual(["☾ vivendi"]);
});

const FULL = "The cell's run was not fully recorded: disk is full. Fix this, then run the cell again to record it.";
const RESTARTED = "The kernel was restarted, so variables and imports from earlier runs are gone.";

test("a kernel message shows until one without it arrives", () => {
  const store = storeWith();
  expect(notices(store)).toEqual([]);
  apply(store, kernel("idle", RESTARTED));
  expect(notices(store)).toEqual([RESTARTED]);
  apply(store, kernel("busy"));
  expect(notices(store)).toEqual([]);
});

test("the page's own notice shows after the server's", () => {
  const store = storeWith(kernel("idle", RESTARTED));
  store.notice.value = "Copied only the first 1,000 of 5,000 rows. A .csv pin writes all of it.";
  expect(notices(store)).toEqual([RESTARTED, store.notice.value]);
  store.notice.value = null;
  expect(notices(store)).toEqual([RESTARTED]);
});

/** What the server sends when c1's run can't be recorded, up to the run's end. */
const failed = [kernel("busy"), started("c1", 1), kernel("busy", FULL), finished("c1", 1, FULL)];
/** How the next run in a queue starts after that. */
const next = (cellId: string): ServerBroadcast[] => [kernel("busy"), started(cellId, 2)];

test("an unrecorded run names its cell until that cell runs again", () => {
  const queued = storeWith(...failed, ...next("c3"));
  expect(notices(queued)).toEqual([`cell 1 · ${FULL}`]);
  apply(queued, finished("c3", 2));
  const ended = storeWith(...failed, ...next("c3"), finished("c3", 2), kernel("idle"));
  for (const store of [queued, ended]) {
    expect(notices(store)).toEqual([`cell 1 · ${FULL}`]);
    apply(store, started("c1", 3));
    expect(notices(store)).toEqual([]);
    apply(store, finished("c1", 3), started("c4", 4));
    expect(notices(store)).toEqual([]);
  }
});

test("an unrecorded run's notice goes when its cell is deleted", () => {
  const queued = storeWith(...failed, ...next("c3"));
  const alone = storeWith(...failed, kernel("idle", FULL));
  const joined = storeWith(kernel("idle", FULL), started("c1", 1), finished("c1", 1, FULL));
  for (const store of [queued, alone, joined]) {
    expect(notices(store)).toEqual([`cell 1 · ${FULL}`]);
    apply(store, deleted("c1"));
    expect(notices(store)).toEqual([]);
  }
});

test("the notice of a running cell that is gone never names the next one", () => {
  for (const gone of [deleted("c1"), snapshot(1, undefined, CELLS.slice(1))]) {
    const store = storeWith(kernel("busy"), started("c1", 1), kernel("busy", FULL), gone, finished("c1", 1, FULL), ...next("c3"));
    expect(notices(store)).toEqual([]);
  }
});

/** Stores of a page that saw c1 and c4 fail in one queue, and of one that joined while c4 ran. */
const bothFailed = (): Store[] => [
  storeWith(...failed, ...next("c4"), kernel("busy", FULL)),
  storeWith(kernel("busy", FULL), started("c1", 1), finished("c1", 1, FULL), started("c4", 2)),
];

test("a running cell keeps its notice when an earlier cell has the same one", () => {
  for (const store of bothFailed()) {
    expect(notices(store)).toEqual([`cells 1, 3 · ${FULL}`]);
    apply(store, deleted("c1"));
    expect(notices(store)).toEqual([`cell 2 · ${FULL}`]);
    apply(store, finished("c4", 2, FULL), kernel("idle", FULL));
    expect(notices(store)).toEqual([`cell 2 · ${FULL}`]);
    apply(store, deleted("c4"));
    expect(notices(store)).toEqual([]);
  }
});

test("cells with the same notice share a line", () => {
  const store = storeWith(...failed, ...next("c4"), kernel("busy", FULL), finished("c4", 2, FULL), kernel("idle", FULL));
  expect(notices(store)).toEqual([`cells 1, 3 · ${FULL}`]);
  apply(store, started("c3", 3), finished("c3", 3, "Another reason."));
  expect(notices(store)).toEqual([`cells 1, 3 · ${FULL}`, "cell 2 · Another reason."]);
  apply(store, deleted("c1"));
  expect(notices(store)).toEqual(["cell 1 · Another reason.", `cell 2 · ${FULL}`]);
});

test("a notice during a run names the running cell", () => {
  expect(notices(storeWith(kernel("busy"), started("c3", 1), kernel("busy", FULL)))).toEqual([`cell 2 · ${FULL}`]);
  // A client that joins during the run gets the message before the runs.
  expect(notices(storeWith(kernel("busy", FULL), started("c1", 1), finished("c1", 1), started("c3", 2)))).toEqual([`cell 2 · ${FULL}`]);
  expect(notices(storeWith(started("c3", 1), deleted("c3"), kernel("busy", FULL)))).toEqual([FULL]);
});

test("a kernel message doesn't repeat a cell's notice", () => {
  const store = storeWith(...failed);
  for (const state of ["idle", "busy", "dead"] as const) {
    apply(store, kernel(state, FULL));
    expect(notices(store)).toEqual([`cell 1 · ${FULL}`]);
  }
  apply(store, kernel("idle", `${RESTARTED} ${FULL}`));
  expect(notices(store)).toEqual([RESTARTED, `cell 1 · ${FULL}`]);
});

const UNSAVED = "The notebook could not be saved: disk is full. Your edits are only in memory. Fix this, then edit any cell to save them all.";
const GONE = "Cell c9 no longer exists; it was probably deleted by another client. Reload the notebook and try again.";
const BELOW = "The cell above changed in the file before an edit made here was saved. This cell holds the edit. Keep one and delete the other.";

const save = (error: string | null): ServerBroadcast => ({ type: "save", error });
const rejected = (message: string): ServerBroadcast => ({ type: "rejected", op: { type: "delete", cellId: "c9" }, message });
const conflict = (cellId: string, message = BELOW): ServerBroadcast => ({ type: "conflict", cellId, message });

test("a failed save shows until one works", () => {
  const store = storeWith(save(UNSAVED));
  expect(notices(store)).toEqual([UNSAVED]);
  apply(store, save(null));
  expect(notices(store)).toEqual([]);
});

test("a refusal shows until it is forgotten", () => {
  const store = storeWith(rejected(GONE));
  expect(notices(store)).toEqual([GONE]);
  store.rejected.value = null;
  expect(notices(store)).toEqual([]);
});

test("a conflict names its cell until that cell goes", () => {
  const store = storeWith(conflict("c3"));
  expect(notices(store)).toEqual([`cell 2 · ${BELOW}`]);
  apply(store, conflict("c4"));
  expect(notices(store)).toEqual([`cells 2, 3 · ${BELOW}`]);
  apply(store, deleted("c3"));
  expect(notices(store)).toEqual([`cell 2 · ${BELOW}`]);
  apply(store, conflict("c2")); // markdown, so it has no number
  expect(notices(store)).toEqual([`cell 2 · ${BELOW}`]);
  apply(store, deleted("c4"));
  expect(notices(store)).toEqual([BELOW]);
  apply(store, deleted("c2"));
  expect(notices(store)).toEqual([]);
});

test("notices come in order, each once", () => {
  const ofCells = [`cell 1 · ${FULL}`, `cell 2 · ${BELOW}`];
  const store = storeWith(...failed, kernel("idle", RESTARTED), conflict("c3"), rejected(GONE), save(UNSAVED));
  expect(notices(store)).toEqual([RESTARTED, UNSAVED, GONE, ...ofCells]);
  apply(store, rejected(RESTARTED));
  expect(notices(store)).toEqual([RESTARTED, UNSAVED, ...ofCells]);
  apply(store, rejected(FULL));
  expect(notices(store)).toEqual([RESTARTED, UNSAVED, ...ofCells]);
});
