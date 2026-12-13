// What a client that joins late is sent about earlier runs: outputs come from SQLite,
// and variables only from the kernel that still holds them (#83, #93).
import { Database, type SQLiteError } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KernelBroadcast, KernelMessage, KernelRequest, Output, RunFinishedBroadcast, RunStatus, ServerBroadcast } from "@nb/protocol";
import { dbPath, openDb } from "../src/db/db.ts";
import { RunStore } from "../src/session/runs.ts";
import { cellHash, Session, type SessionKernel } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const NOTEBOOK = "# %%\nx = 1\n\n# %%\nprint(x)\n";
const VARS = [{ name: "x", type: "int", summary: "1" }];

/** A kernel that says only what the test tells it to. */
class FakeKernel implements SessionKernel {
  private message: (message: KernelMessage) => void = () => {};
  private exit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
  restartFailure: string | undefined;
  readonly ready = true;
  readonly sent: KernelRequest[] = [];

  send(request: KernelRequest): void {
    this.sent.push(request);
  }
  interrupt(): void {}
  onMessage(listener: typeof this.message): () => void {
    this.message = listener;
    return () => {};
  }
  onExit(listener: typeof this.exit): () => void {
    this.exit = listener;
    return () => {};
  }
  restart(): Promise<string | undefined> {
    return Promise.resolve(this.restartFailure);
  }
  stop(): Promise<void> {
    return Promise.resolve();
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  say(message: KernelMessage): void {
    this.message(message);
  }
  crash(): void {
    this.exit(1, null);
  }
}

interface Setup {
  session: Session;
  client: FakeClient;
  kernel: FakeKernel;
  db: Database;
  /** Run a cell that prints `text` and sets x, as run number `seq`. */
  run: (cellId: string, seq: number, text: string) => void;
}

function setup(db: Database = openDb(":memory:"), text = NOTEBOOK): Setup {
  cleanups.push(() => db.close());
  const kernel = new FakeKernel();
  const session = new Session({ project: tmpdir(), path: "demo.nb.py", text, kernel, db });
  cleanups.push(() => session.stopWatching());
  const client = new FakeClient();
  session.join(client);
  const run = (cellId: string, seq: number, text: string): void => {
    session.apply(client, { type: "run", cellIds: [cellId] });
    kernel.say({ type: "stream", exec_id: `run-${seq}`, name: "stdout", text });
    kernel.say({ type: "vars", exec_id: `run-${seq}`, vars: VARS });
    kernel.say({ type: "done", exec_id: `run-${seq}`, status: "ok", reads: [] });
  };
  return { session, client, kernel, db, run };
}

/** What a client that joins now gets after the snapshot and the kernel state, and before `joined`, which ends it. */
function replay(session: Session): ServerBroadcast[] {
  const late = new FakeClient();
  session.join(late)();
  expect(late.got.at(-1)).toEqual({ type: "joined" });
  return late.got.slice(2, -1);
}

const SOURCES: Record<string, string> = { c1: "x = 1\n", c2: "print(x)\n" };
const started = (cellId: string, seq: number, source = SOURCES[cellId]!): ServerBroadcast => ({ type: "runStarted", cellId, seq, source });
const printed = (cellId: string, seq: number, text: string): ServerBroadcast => ({
  type: "output",
  cellId,
  seq,
  output: { kind: "stream", name: "stdout", text },
});
const finished = (cellId: string, seq: number): RunFinishedBroadcast =>({ type: "runFinished", cellId, seq, status: "ok", reads: [] });
const vars = (cellId: string): ServerBroadcast => ({ type: "vars", cellId, vars: VARS });
const NOT_RECORDED = "The cell's run was not fully recorded: disk is full. Fix this, then run the cell again to record it.";

describe("replay to a client that joins late", () => {
  test("every kind of output reads back in order", () => {
    const { session, client, kernel } = setup();
    session.apply(client, { type: "run", cellIds: ["c1"] });
    const exec_id = "run-1";
    const data = [{ mime: "image/png", blob: "abc" }, { mime: "text/html", text: "" }, { mime: "text/plain", text: "<Figure>" }];
    const odd = "nul \0, bom ﻿, emoji \u{1F600}\r\n";
    kernel.say({ type: "stream", exec_id, name: "stderr", text: odd });
    kernel.say({ type: "display", exec_id, data });
    kernel.say({ type: "display", exec_id, data: [] });
    kernel.say({ type: "result", exec_id, data: [{ mime: "text/plain", text: "2" }] });
    kernel.say({ type: "error", exec_id, ename: "E", evalue: "", traceback: ["Traceback:\n", "E\n"] });
    kernel.say({ type: "error", exec_id, ename: "E", evalue: "bad", traceback: [] });
    for (let i = 6; i < 12; i++) kernel.say({ type: "stream", exec_id, name: "stdout", text: `${i}` });
    const outputs: Output[] = [
      { kind: "stream", name: "stderr", text: odd },
      { kind: "display", data },
      { kind: "display", data: [] },
      { kind: "result", data: [{ mime: "text/plain", text: "2" }] },
      { kind: "error", ename: "E", evalue: "", traceback: ["Traceback:\nE\n"] }, // stored as one entry
      { kind: "error", ename: "E", evalue: "bad", traceback: [] },
      ...[6, 7, 8, 9, 10, 11].map((i): Output => ({ kind: "stream", name: "stdout", text: `${i}` })),
    ];
    // The run is still going, so nothing says it finished.
    expect(replay(session)).toEqual([
      started("c1", 1),
      ...outputs.map((output): ServerBroadcast => ({ type: "output", cellId: "c1", seq: 1, output })),
    ]);
  });

  test("outputs come from SQLite, each cell's from its own latest run (#83)", () => {
    const { session, db, run } = setup();
    run("c1", 1, "old");
    run("c2", 2, "two");
    run("c1", 3, "new");
    db.run("UPDATE outputs SET text = text || ' from the database'");
    expect(replay(session)).toEqual([
      started("c1", 3),
      printed("c1", 3, "new from the database"),
      vars("c1"),
      finished("c1", 3),
      started("c2", 2),
      printed("c2", 2, "two from the database"),
      vars("c2"),
      finished("c2", 2),
      { type: "freshness", cells: [{ cellId: "c2", state: "order" }] },
    ]);
  });

  test("a run carries the code it ran, which a later edit of its cell doesn't change", () => {
    const { session, client, kernel, run } = setup();
    run("c1", 1, "one");
    session.apply(client, { type: "run", cellIds: ["c1", "c2"] });
    session.apply(client, { type: "edit", cellId: "c2", source: "print(x + 1)\n", version: 0 }); // while its run waits
    kernel.say({ type: "done", exec_id: "run-2", status: "ok", reads: [] });
    expect(client.got.filter(({ type }) => type === "runStarted").at(-1)).toEqual({ type: "runStarted", cellId: "c2", seq: 3, source: "print(x)\n", yours: true });
    session.apply(client, { type: "edit", cellId: "c1", source: "x = 2\n", version: 0 });
    expect(replay(session).filter(({ type }) => type === "runStarted")).toEqual([started("c1", 2), started("c2", 3)]);
  });

  for (const failure of [undefined, "Python was not found."]) {
    test(`a restart that ${failure === undefined ? "works" : "fails"} drops the old variables and keeps the outputs (#83)`, async () => {
      const { session, client, kernel, run } = setup();
      run("c1", 1, "one");
      expect(replay(session)).toContainEqual(vars("c1"));
      kernel.restartFailure = failure;
      const over = client.next((m) => m.type === "kernel" && m.state === (failure === undefined ? "idle" : "dead"));
      session.apply(client, { type: "restart" });
      const kept = [started("c1", 1), printed("c1", 1, "one"), finished("c1", 1)];
      const order: ServerBroadcast = { type: "freshness", cells: [{ cellId: "c1", state: "order" }] }; // #101
      expect(replay(session)).toEqual([...kept, order]); // while it restarts
      await over;
      expect(replay(session)).toEqual([...kept, order]);
      if (failure !== undefined) return;
      run("c2", 2, "two");
      expect(replay(session)).toEqual([...kept, started("c2", 2), printed("c2", 2, "two"), vars("c2"), finished("c2", 2), order]);
    });
  }

  test("a re-run that reports no variables keeps the cell's, as the kernel reports only changes", () => {
    const { session, client, kernel, run } = setup();
    run("c1", 1, "one");
    session.apply(client, { type: "run", cellIds: ["c1"] });
    kernel.say({ type: "done", exec_id: "run-2", status: "ok", reads: [] });
    expect(replay(session)).toEqual([started("c1", 2), vars("c1"), finished("c1", 2)]);
  });

  test("a run's variables are added to those that the cell's earlier runs reported", () => {
    const { session, client, kernel, run } = setup();
    const y = { name: "y", type: "str", summary: "'two'" };
    const x = { name: "x", type: "int", summary: "2" };
    run("c1", 1, "one");
    for (const [seq, reported] of [[2, y], [3, x]] as const) {
      session.apply(client, { type: "run", cellIds: ["c1"] });
      kernel.say({ type: "vars", exec_id: `run-${seq}`, vars: [reported] });
      kernel.say({ type: "done", exec_id: `run-${seq}`, status: "ok", reads: [] });
    }
    expect(client.got.filter((m) => m.type === "vars").slice(-2)).toEqual([
      { type: "vars", cellId: "c1", vars: [...VARS, y] },
      { type: "vars", cellId: "c1", vars: [y, x] },
    ]);
    expect(replay(session)).toEqual([started("c1", 3), { type: "vars", cellId: "c1", vars: [y, x] }, finished("c1", 3)]);
  });

  test("a global that the kernel removed leaves the variables of every cell, and the clients are told", () => {
    const { session, client, kernel, run } = setup();
    const y = { name: "y", type: "str", summary: "'two'" };
    run("c1", 1, "one");
    session.apply(client, { type: "run", cellIds: ["c2"] });
    kernel.say({ type: "vars", exec_id: "run-2", vars: [y, ...VARS] });
    kernel.say({ type: "done", exec_id: "run-2", status: "ok", reads: [] });
    session.apply(client, { type: "run", cellIds: ["c2"] });
    kernel.say({ type: "vars", exec_id: "run-3", vars: [], removed: ["x"] });
    kernel.say({ type: "done", exec_id: "run-3", status: "ok", reads: [] });
    expect(client.got.filter((m) => m.type === "vars").slice(-2)).toEqual([
      { type: "vars", cellId: "c1", vars: [] },
      { type: "vars", cellId: "c2", vars: [y] },
    ]);
    expect(replay(session)).toEqual([
      started("c1", 1),
      printed("c1", 1, "one"),
      { type: "vars", cellId: "c1", vars: [] },
      finished("c1", 1),
      started("c2", 3),
      { type: "vars", cellId: "c2", vars: [y] },
      finished("c2", 3),
    ]);
  });

  test("a crash drops the variables of every cell, the running one included (#83)", () => {
    const { session, client, kernel, run } = setup();
    run("c1", 1, "one");
    session.apply(client, { type: "run", cellIds: ["c2"] });
    kernel.say({ type: "vars", exec_id: "run-2", vars: VARS });
    kernel.crash();
    expect(replay(session)).toEqual([
      started("c1", 1),
      printed("c1", 1, "one"),
      finished("c1", 1),
      started("c2", 2),
      { type: "output", cellId: "c2", seq: 2, output: { kind: "error", ename: "KernelDied", evalue: expect.any(String), traceback: [] } },
      { type: "runFinished", cellId: "c2", seq: 2, status: "error", reads: [] },
      { type: "freshness", cells: [{ cellId: "c1", state: "order" }, { cellId: "c2", state: "order" }] }, // #101
    ]);
  });

  test("a run whose end could not be recorded still replays as finished", async () => {
    const { session, client, db } = setup();
    session.apply(client, { type: "run", cellIds: ["c1"] });
    db.run("CREATE TRIGGER full BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    const idle = client.next((m) => m.type === "kernel" && m.state === "idle");
    session.apply(client, { type: "restart" });
    await idle;
    const unrecorded = "The end of the stopped cell's run could not be recorded: disk is full. Fix this before you run cells.";
    expect(replay(session)).toEqual([
      started("c1", 1),
      { type: "runFinished", cellId: "c1", seq: 1, status: "interrupted", reads: [], unrecorded },
      { type: "freshness", cells: [{ cellId: "c1", state: "order" }] }, // #101
    ]);
  });

  test("a replay says which run was not fully recorded, after a later run that was", () => {
    const { session, db, run } = setup();
    db.run("CREATE TRIGGER full BEFORE INSERT ON outputs BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    run("c1", 1, "one");
    db.run("DROP TRIGGER full");
    run("c2", 2, "two");
    const late = new FakeClient();
    session.join(late);
    expect(late.got[1]).toEqual({ type: "kernel", state: "idle" });
    expect(replay(session)).toEqual([
      started("c1", 1),
      vars("c1"),
      { ...finished("c1", 1), unrecorded: NOT_RECORDED },
      started("c2", 2),
      printed("c2", 2, "two"),
      vars("c2"),
      finished("c2", 2),
    ]);
  });

  test("an output that could only be half recorded is left out, and the ones after it are kept", () => {
    const { session, client, kernel, db } = setup();
    db.run("CREATE TRIGGER full BEFORE INSERT ON output_data WHEN NEW.text = 'lost' BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    session.apply(client, { type: "run", cellIds: ["c1"] });
    const exec_id = "run-1";
    const lost = [{ mime: "image/png", blob: "abc" }, { mime: "text/plain", text: "lost" }];
    const kept = [{ mime: "text/plain", text: "kept" }];
    kernel.say({ type: "stream", exec_id, name: "stdout", text: "one" });
    kernel.say({ type: "display", exec_id, data: lost });
    kernel.say({ type: "display", exec_id, data: kept });
    kernel.say({ type: "stream", exec_id, name: "stdout", text: "two" });
    kernel.say({ type: "done", exec_id, status: "ok", reads: [] });
    expect(client.got).toContainEqual({ type: "output", cellId: "c1", seq: 1, output: { kind: "display", data: lost } });
    expect(replay(session)).toEqual([
      started("c1", 1),
      printed("c1", 1, "one"),
      { type: "output", cellId: "c1", seq: 1, output: { kind: "display", data: kept } },
      printed("c1", 1, "two"),
      { ...finished("c1", 1), unrecorded: NOT_RECORDED },
    ]);
    expect(db.query("SELECT idx FROM outputs ORDER BY idx").values()).toEqual([[0], [1], [2]]);
  });

  test.each<[end: string, finish: (session: Session, client: FakeClient, kernel: FakeKernel) => void]>([
    ["its end", (_session, _client, kernel) => kernel.say({ type: "done", exec_id: "run-1", status: "ok", reads: [] })],
    ["a restart", (session, client) => session.apply(client, { type: "restart" })],
    ["a crash", (_session, _client, kernel) => kernel.crash()],
  ])("a run waits once for a database that another program locked, up to %s, and later outputs are kept", (_end, finish) => {
    const dir = mkdtempSync(join(tmpdir(), "nb-locked-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "nb.db");
    const { session, client, kernel, db } = setup(openDb(path));
    const other = new Database(path);
    cleanups.push(() => other.close());
    const print = (text: string): void => kernel.say({ type: "stream", exec_id: "run-1", name: "stdout", text });
    const timeLocked = (work: () => void): number => {
      other.run("BEGIN IMMEDIATE");
      const start = performance.now();
      work();
      const ms = performance.now() - start;
      other.run("ROLLBACK");
      return ms;
    };
    session.apply(client, { type: "run", cellIds: ["c1"] });
    db.run("PRAGMA busy_timeout = 100"); // keeps the one wait short
    expect(timeLocked(() => Array.from({ length: 50 }, (_, i) => print(`${i}`)))).toBeLessThan(2500); // 50 waits take 5 s
    expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 }); // for the next run
    print("kept");
    expect(timeLocked(() => finish(session, client, kernel))).toBeLessThan(2500);
    const texts = (got: ServerBroadcast[]): string[] => got.flatMap((m) => (m.type === "output" && m.output.kind === "stream" ? [m.output.text] : []));
    expect(texts(client.got)).toEqual([...Array(50).keys(), "kept"].map(String));
    expect(client.types()).toContain("runFinished");
    expect(texts(replay(session))).toEqual(["kept"]);
  });

  test("a cell turned into markdown on disk has no run to replay (#93)", () => {
    const { session, run } = setup();
    run("c1", 1, "one");
    run("c2", 2, "two");
    session.reload("# %% [md]\n# x = 1\n\n# %%\nprint(x)\n");
    expect(session.cellIds()).toEqual(["c1", "c2"]);
    expect(replay(session)).toEqual([started("c2", 2), printed("c2", 2, "two"), vars("c2"), finished("c2", 2)]);
  });

  test("a code cell edited on disk that can't re-run replays its old output, marked stale (#93)", () => {
    const { session, kernel, run } = setup();
    run("c1", 1, "one");
    kernel.crash();
    session.reload(NOTEBOOK.replace("x = 1", "x = 2"));
    expect(replay(session)).toEqual([
      started("c1", 1),
      printed("c1", 1, "one"),
      finished("c1", 1),
      { type: "freshness", cells: [{ cellId: "c1", state: "stale" }] },
    ]);
  });

  test("a client whose replay can't be read is not left connected", () => {
    const { session, client, db, run } = setup();
    run("c1", 1, "one");
    db.run("ALTER TABLE outputs RENAME TO gone");
    const late = new FakeClient();
    expect(() => session.join(late)).toThrow(/outputs could not be read.*Fix this, then open the notebook again/);
    session.apply(client, { type: "edit", cellId: "c2", source: "y\n", version: 0 });
    expect(late.got).toEqual([]); // no snapshot either: the server sends openFailed instead
  });
});

// A second session on the same database stands in for the restarted server.
describe("outputs restored after a server restart", () => {
  const order = (...cellIds: string[]): ServerBroadcast => ({ type: "freshness", cells: cellIds.map((cellId) => ({ cellId, state: "order" })) });
  const hash = (source: string): string => cellHash({ kind: "code", source, attrs: [] });

  test("each code cell shows its hash's latest run, marked order", () => {
    const { db, run } = setup();
    run("c1", 1, "old");
    run("c1", 2, "new");
    run("c2", 3, "two");
    expect(replay(setup(db).session)).toEqual([
      started("c1", 2),
      printed("c1", 2, "new"),
      finished("c1", 2),
      started("c2", 3),
      printed("c2", 3, "two"),
      finished("c2", 3),
      order("c1", "c2"),
    ]);
  });

  test("a run of another notebook or of other code is not shown", () => {
    const { db, run } = setup();
    run("c1", 1, "one");
    run("c2", 2, "two");
    const store = new RunStore(db);
    store.finish(store.start("other.nb.py", hash(SOURCES.c1!), 0, SOURCES.c1), "ok", 0);
    store.finish(store.start("demo.nb.py", hash("x = 2\n"), 0, "x = 2\n"), "ok", 0);
    const { session } = setup(db, NOTEBOOK.replace("print(x)", "print(x + 1)"));
    expect(replay(session)).toEqual([started("c1", 1), printed("c1", 1, "one"), finished("c1", 1), order("c1")]);
  });

  test("a run left running by a dead server replays as interrupted", () => {
    const { session, client, kernel, db } = setup();
    session.apply(client, { type: "run", cellIds: ["c1"] });
    kernel.say({ type: "stream", exec_id: "run-1", name: "stdout", text: "one" });
    expect(replay(setup(db).session)).toEqual([
      started("c1", 1),
      printed("c1", 1, "one"),
      { type: "runFinished", cellId: "c1", seq: 1, status: "interrupted", reads: [] },
      order("c1"),
    ]);
  });

  test("a run recorded without its code carries the cell's source", () => {
    const db = openDb(":memory:");
    const store = new RunStore(db);
    store.finish(store.start("demo.nb.py", hash(SOURCES.c1!), 0), "ok", 0);
    expect(replay(setup(db).session)).toEqual([started("c1", 1, "x = 1\n"), finished("c1", 1), order("c1")]);
  });

  test("a restored run carries its stored code, not the cell's source", () => {
    const db = openDb(":memory:");
    const store = new RunStore(db);
    store.finish(store.start("demo.nb.py", hash(SOURCES.c1!), 0, "x = 1"), "ok", 0); // same hash, as cellHash drops the final newline
    expect(replay(setup(db).session)).toEqual([started("c1", 1, "x = 1"), finished("c1", 1), order("c1")]);
  });

  test("two cells of one text both show its latest run, each under its own id", () => {
    const twice = "# %%\nprint(1)\n\n# %%\nprint(1)\n";
    const { db, run } = setup(undefined, twice);
    run("c2", 1, "1\n");
    const shown = (cellId: string): ServerBroadcast[] => [started(cellId, 1, "print(1)\n"), printed(cellId, 1, "1\n"), finished(cellId, 1)];
    expect(replay(setup(db, twice).session)).toEqual([...shown("c1"), ...shown("c2"), order("c1", "c2")]);
  });

  test("a blank code cell shows no restored run", () => {
    const blank = "# %%\n\n# %%\nx = 1\n";
    const { db, run } = setup(undefined, blank);
    run("c1", 1, "");
    run("c2", 2, "two");
    expect(replay(setup(db, blank).session)).toEqual([started("c2", 2, "x = 1\n"), printed("c2", 2, "two"), finished("c2", 2), order("c2")]);
  });

  test("a run after the reopen is judged as after a lost kernel", () => {
    const { db, run } = setup();
    run("c1", 1, "one");
    run("c2", 2, "two");
    const below = setup(db);
    below.run("c2", 3, "three");
    expect(replay(below.session)).toEqual([
      started("c1", 1),
      printed("c1", 1, "one"),
      finished("c1", 1),
      started("c2", 3),
      printed("c2", 3, "three"),
      vars("c2"),
      finished("c2", 3),
      order("c1"),
    ]);
    const above = setup(db);
    above.run("c1", 4, "four");
    expect(replay(above.session)).toEqual([
      started("c1", 4),
      printed("c1", 4, "four"),
      vars("c1"),
      finished("c1", 4),
      started("c2", 3),
      printed("c2", 3, "three"),
      finished("c2", 3),
      order("c2"),
    ]);
  });

  test("editing a restored cell marks it stale", () => {
    const { db, run } = setup();
    run("c1", 1, "one");
    const { session, client } = setup(db);
    session.apply(client, { type: "edit", cellId: "c1", source: "x = 2\n", version: 0 });
    const stale: ServerBroadcast = { type: "freshness", cells: [{ cellId: "c1", state: "stale" }] };
    expect(client.got.at(-1)).toEqual(stale);
    expect(replay(session)).toEqual([started("c1", 1), printed("c1", 1, "one"), finished("c1", 1), stale]);
  });
});

describe("a .nb folder that changes while the notebook is open", () => {
  const GONE =
    '.nb/nb.db was deleted or replaced while the notebook was open. Run "nb server stop", then open the notebook again. This stops all kernels, so their variables are lost. ' +
    "If another nb.db was put in its place, delete .nb/nb.db-wal and .nb/nb.db-shm after the stop and before you open any notebook of the project, unless they came with the new file. Old ones would overwrite its data.";

  function setupProject(): Setup & { project: string; nb: string } {
    const project = mkdtempSync(join(tmpdir(), "nb-gone-"));
    cleanups.push(() => rmSync(project, { recursive: true, force: true }));
    return { ...setup(openDb(dbPath(project))), project, nb: join(project, ".nb") };
  }

  test.each<[what: string, replace: (project: string, nb: string) => void]>([
    ["deleted", () => {}],
    ["deleted and made again with a new database", (project) => openDb(dbPath(project)).close()],
    ["replaced by a file", (_project, nb) => writeFileSync(nb, "")],
  ])("%s: no client can join or run a cell, and each is told what helps", (_what, replace) => {
    const { session, client, kernel, run, project, nb } = setupProject();
    run("c1", 1, "one");
    rmSync(nb, { recursive: true });
    replace(project, nb);
    const late = new FakeClient();
    expect(() => session.join(late)).toThrow(new Error(`The notebook's outputs could not be read, because ${GONE}`));
    expect(late.got).toEqual([]);

    client.clear();
    kernel.sent.length = 0;
    session.apply(client, { type: "run", cellIds: ["c1", "c2"] });
    const message = `The code was not run, because ${GONE}`;
    expect(client.got).toEqual([
      { type: "rejected", op: { type: "run", cellIds: ["c1", "c2"] }, message },
      { type: "kernel", state: "idle", message },
    ]);
    expect(kernel.sent).toEqual([]);
  });

  const LOST = `The cell's run was not recorded, because ${GONE}`;
  const RESTARTED = "The kernel was restarted, so variables and imports from earlier runs are gone.";
  const DIED = "The kernel stopped unexpectedly, so in-memory state was lost. Restart the kernel to run cells again.";
  const print = (kernel: FakeKernel): void => kernel.say({ type: "stream", exec_id: "run-1", name: "stdout", text: "one" });
  const done = (kernel: FakeKernel): void => kernel.say({ type: "done", exec_id: "run-1", status: "ok", reads: [] });
  const kernelMessages = (client: FakeClient): ServerBroadcast[] => client.got.filter((m) => m.type === "kernel");

  describe.each<[what: string, remove: (project: string, nb: string) => void]>([
    ["deleted", (_project, nb) => rmSync(nb, { recursive: true })],
    ["moved away, where SQLite goes on writing to it", (project, nb) => renameSync(nb, join(project, "moved"))],
    [
      "deleted and made again with a new database",
      (project, nb) => {
        rmSync(nb, { recursive: true });
        openDb(dbPath(project)).close();
      },
    ],
  ])("%s during a run", (_what, remove) => {
    test.each<[end: string, finish: (kernel: FakeKernel, session: Session, client: FakeClient) => void, status: RunStatus, told: Omit<KernelBroadcast, "type">[]]>([
      ["ends", done, "ok", [{ state: "busy", message: LOST }, { state: "idle", message: LOST }]],
      ["prints and ends", (kernel) => (print(kernel), done(kernel)), "ok", [{ state: "busy", message: LOST }, { state: "idle", message: LOST }]],
      ["is ended by a restart", (_kernel, session, client) => session.apply(client, { type: "restart" }), "interrupted", [{ state: "starting" }, { state: "idle", message: `${RESTARTED} ${LOST}` }]],
      ["is ended by a crash", (kernel) => kernel.crash(), "error", [{ state: "busy", message: LOST }, { state: "dead", message: `${DIED} ${LOST}` }]],
    ])("a run that %s keeps its status, and clients are told once what helps", async (_end, finish, status, told) => {
      const { session, client, kernel, project, nb } = setupProject();
      session.apply(client, { type: "run", cellIds: ["c1"] });
      remove(project, nb);
      client.clear();
      const over = client.next((m) => m.type === "kernel" && (m.state === "idle" || m.state === "dead"));
      finish(kernel, session, client);
      await over;
      expect(client.got).toContainEqual({ type: "runFinished", cellId: "c1", seq: 1, status, reads: [], unrecorded: LOST });
      expect(kernelMessages(client)).toEqual(told.map((message) => ({ type: "kernel", ...message })));
    });
  });

  test("moved away during a run: no write fails, so only the check at the run's end notices", () => {
    const { session, client, kernel, db, project, nb } = setupProject();
    session.apply(client, { type: "run", cellIds: ["c1"] });
    renameSync(nb, join(project, "moved"));
    client.clear();
    print(kernel);
    expect(kernelMessages(client)).toEqual([]);
    done(kernel);
    expect(kernelMessages(client)).toContainEqual({ type: "kernel", state: "busy", message: LOST });
    expect(db.query("SELECT status, text FROM runs JOIN outputs ON run = seq").all()).toEqual([{ status: "ok", text: "one" }]);
  });

  test("deleted during a run that has a notice for another error: the new one replaces it when the run ends", () => {
    const { session, client, kernel, db, nb } = setupProject();
    db.run("CREATE TRIGGER full BEFORE INSERT ON outputs BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    session.apply(client, { type: "run", cellIds: ["c1"] });
    client.clear();
    print(kernel);
    rmSync(nb, { recursive: true });
    print(kernel);
    done(kernel);
    expect(client.got).toContainEqual({ type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [], unrecorded: LOST });
    expect(kernelMessages(client)).toEqual([
      { type: "kernel", state: "busy", message: "The cell's run was not fully recorded: disk is full. Fix this, then run the cell again to record it." },
      { type: "kernel", state: "idle", message: LOST },
    ]);
  });

  test("a backup moved over nb.db: the advice keeps the old runs out of it", () => {
    const { session, client, db, run, project } = setupProject();
    for (let seq = 1; seq <= 60; seq++) run("c1", seq, "old");
    const backup = join(project, "backup.db");
    const saved = openDb(backup);
    new RunStore(saved).start("demo.nb.py", "restored", 0);
    saved.close();
    const path = dbPath(project);
    renameSync(backup, path);

    expect(() => session.join(new FakeClient())).toThrow(new Error(`The notebook's outputs could not be read, because ${GONE}`));
    client.clear();
    session.apply(client, { type: "run", cellIds: ["c1"] });
    expect(client.got).toContainEqual({ type: "rejected", op: { type: "run", cellIds: ["c1"] }, message: `The code was not run, because ${GONE}` });
    const leftover = [`${path}-wal`, `${path}-shm`];
    expect(leftover.map((file) => existsSync(file))).toEqual([true, true]); // nb can't know whose they are

    db.close();
    for (const file of leftover) rmSync(file, { force: true });
    const reopened = openDb(path);
    cleanups.push(() => reopened.close());
    expect(reopened.query("SELECT seq, cell_hash FROM runs").all()).toEqual([{ seq: 1, cell_hash: "restored" }]);
  });

  test("a backup moved over the file that nb.db links to: the advice names the old files there", () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "nb-gone-")));
    cleanups.push(() => rmSync(project, { recursive: true, force: true }));
    const real = join(project, "real.db");
    mkdirSync(join(project, ".nb"));
    symlinkSync("../real.db", dbPath(project));
    const { session, client, run } = setup(openDb(dbPath(project)));
    run("c1", 1, "one");
    const backup = join(project, "backup.db");
    openDb(backup).close();
    renameSync(backup, real);

    const gone = GONE.replace(".nb/nb.db-wal and .nb/nb.db-shm", `${real}-wal and ${real}-shm`);
    expect(() => session.join(new FakeClient())).toThrow(new Error(`The notebook's outputs could not be read, because ${gone}`));
    session.apply(client, { type: "run", cellIds: ["c1"] });
    expect(client.got).toContainEqual({ type: "rejected", op: { type: "run", cellIds: ["c1"] }, message: `The code was not run, because ${gone}` });
  });

  test("deleted before any run: there are no outputs to read, so a client can still join to edit", () => {
    const { session, nb } = setupProject();
    rmSync(nb, { recursive: true });
    expect(replay(session)).toEqual([]);
  });

  test("closed to nb itself: the open database still works, so runs go on", () => {
    const { session, run, nb } = setupProject();
    chmodSync(nb, 0);
    cleanups.push(() => chmodSync(nb, 0o700));
    run("c1", 1, "one");
    expect(replay(session)).toContainEqual(printed("c1", 1, "one"));
  });

  /** A project whose `nb.db` links to vault/sub/real.db. `file` is that path. */
  function linkedProject(): { project: string; file: string } {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "nb-gone-")));
    cleanups.push(() => rmSync(project, { recursive: true, force: true }));
    for (const folder of [".nb", "vault/sub"]) mkdirSync(join(project, folder), { recursive: true });
    symlinkSync("../vault/sub/real.db", dbPath(project));
    return { project, file: join(project, "vault/sub/real.db") };
  }

  function setMode(folder: string, mode: number): void {
    chmodSync(folder, mode);
    cleanups.push(() => chmodSync(folder, 0o700));
  }

  test.each(["vault/sub", "vault"])("nb.db links into %s, which is closed to nb itself: runs and joins go on", (folder) => {
    const { project } = linkedProject();
    const { session, client, run } = setup(openDb(dbPath(project)));
    run("c1", 1, "one");
    setMode(join(project, folder), 0);
    run("c2", 2, "two");
    expect(client.got).toContainEqual(finished("c2", 2));
    expect(replay(session)).toEqual([started("c1", 1), printed("c1", 1, "one"), vars("c1"), finished("c1", 1), started("c2", 2), printed("c2", 2, "two"), vars("c2"), finished("c2", 2)]);
  });

  test("nb.db links into a folder that nb can use but not list: it opens, and a lost nb.db-wal is noticed", () => {
    const { project, file } = linkedProject();
    setMode(join(project, "vault/sub"), 0o300);
    const { session, run } = setup(openDb(dbPath(project)));
    run("c1", 1, "one");
    expect(replay(session)).toContainEqual(printed("c1", 1, "one"));
    rmSync(`${file}-wal`);
    expect(() => session.join(new FakeClient())).toThrow("real.db-wal was deleted or replaced while the notebook was open.");
  });

  const ADVICE = 'Run "nb server stop", then open the notebook again. This stops all kernels, so their variables are lost. Recent runs may be missing from the database.';

  describe.each(["nb.db-wal", "nb.db-shm"])("only %s", (name) => {
    const FILE_LOST = `.nb/${name} was deleted or replaced while the notebook was open. ${ADVICE}`;
    const MAYBE_LOST = `The cell's run may not have been recorded, because ${FILE_LOST}`;

    test.each<[what: string, lose: (file: string) => void, left: boolean]>([
      ["deleted", (file) => rmSync(file), false],
      ["replaced", (file) => (writeFileSync(`${file}.new`, ""), renameSync(`${file}.new`, file)), true],
    ])("%s: no client can join or run a cell, and each is told what helps", (_what, lose, left) => {
      const { session, client, kernel, run, nb } = setupProject();
      const file = join(nb, name);
      run("c1", 1, "one");
      lose(file);
      const late = new FakeClient();
      expect(() => session.join(late)).toThrow(new Error(`The notebook's outputs could not be read, because ${FILE_LOST}`));
      expect(late.got).toEqual([]);

      client.clear();
      kernel.sent.length = 0;
      session.apply(client, { type: "run", cellIds: ["c1", "c2"] });
      const message = `The code was not run, because ${FILE_LOST}`;
      expect(client.got).toEqual([
        { type: "rejected", op: { type: "run", cellIds: ["c1", "c2"] }, message },
        { type: "kernel", state: "idle", message },
      ]);
      expect(kernel.sent).toEqual([]);
      expect(existsSync(file)).toBe(left);
    });

    test.each<[end: string, finish: (kernel: FakeKernel, session: Session, client: FakeClient) => void, status: RunStatus, told: Omit<KernelBroadcast, "type">[]]>([
      ["ends", done, "ok", [{ state: "busy", message: MAYBE_LOST }, { state: "idle", message: MAYBE_LOST }]],
      ["prints and ends", (kernel) => (print(kernel), done(kernel)), "ok", [{ state: "busy", message: MAYBE_LOST }, { state: "idle", message: MAYBE_LOST }]],
      ["is ended by a restart", (_kernel, session, client) => session.apply(client, { type: "restart" }), "interrupted", [{ state: "starting" }, { state: "idle", message: `${RESTARTED} ${MAYBE_LOST}` }]],
      ["is ended by a crash", (kernel) => kernel.crash(), "error", [{ state: "busy", message: MAYBE_LOST }, { state: "dead", message: `${DIED} ${MAYBE_LOST}` }]],
    ])("deleted during a run that %s: it keeps its status, and clients are told once what helps", async (_end, finish, status, told) => {
      const { session, client, kernel, nb } = setupProject();
      session.apply(client, { type: "run", cellIds: ["c1"] });
      rmSync(join(nb, name));
      client.clear();
      const over = client.next((m) => m.type === "kernel" && (m.state === "idle" || m.state === "dead"));
      finish(kernel, session, client);
      await over;
      expect(client.got).toContainEqual({ type: "runFinished", cellId: "c1", seq: 1, status, reads: [], unrecorded: MAYBE_LOST });
      expect(kernelMessages(client)).toEqual(told.map((message) => ({ type: "kernel", ...message })));
      expect(existsSync(join(nb, name))).toBe(false);
    });

    test("deleted, then the whole .nb: the advice is the one for a lost nb.db", () => {
      const { session, client, kernel, nb } = setupProject();
      session.apply(client, { type: "run", cellIds: ["c1"] });
      rmSync(join(nb, name));
      print(kernel);
      rmSync(nb, { recursive: true });
      done(kernel);
      expect(client.got).toContainEqual({ type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [], unrecorded: LOST });
      expect(() => session.join(new FakeClient())).toThrow(new Error(`The notebook's outputs could not be read, because ${GONE}`));
    });

    test("deleted before any run: a client can still join to edit", () => {
      const { session, nb } = setupProject();
      rmSync(join(nb, name));
      expect(replay(session)).toEqual([]);
    });

    test("deleted next to the file that nb.db links to: the message names it there", () => {
      const { project, file } = linkedProject();
      const { session, run } = setup(openDb(dbPath(project)));
      run("c1", 1, "one");
      const deleted = name.replace("nb.db", file);
      rmSync(deleted);
      const lost = FILE_LOST.replace(`.nb/${name}`, deleted);
      expect(() => session.join(new FakeClient())).toThrow(new Error(`The notebook's outputs could not be read, because ${lost}`));
    });
  });

  test("a database that isn't in WAL mode has no nb.db-wal or nb.db-shm to lose, so runs go on", () => {
    const project = mkdtempSync(join(tmpdir(), "nb-gone-"));
    cleanups.push(() => rmSync(project, { recursive: true, force: true }));
    const path = dbPath(project);
    const wal = openDb(path);
    wal.run("PRAGMA journal_mode = DELETE");
    wal.close();
    rmSync(`${path}-shm`, { force: true }); // macOS keeps it
    const { session, run } = setup(new Database(path, { strict: true }));
    run("c1", 1, "one");
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(replay(session)).toEqual([started("c1", 1), printed("c1", 1, "one"), vars("c1"), finished("c1", 1)]);
  });

  function moveAndReturn(file: string): void {
    renameSync(file, `${file}.away`);
    renameSync(`${file}.away`, file);
  }

  /** Wait until Apple's SQLite gives up its file. It learns of a change a moment later, and works until then. */
  async function givenUp(db: Database): Promise<void> {
    const error = (): string | undefined => {
      try {
        db.query("SELECT * FROM sqlite_schema").all();
      } catch (err) {
        return (err as SQLiteError).code;
      }
    };
    while (error() !== "SQLITE_IOERR_VNODE") await Bun.sleep(1);
  }

  // Only Apple's SQLite gives up a file that was moved or hard-linked. Elsewhere the connection goes on, so nothing is lost.
  describe.skipIf(process.platform !== "darwin").each<[what: string, disturb: (file: string) => void]>([
    ["moved away and back", moveAndReturn],
    ["hard-linked, and the link deleted", (file) => (linkSync(file, `${file}.link`), rmSync(`${file}.link`))],
  ])("nb.db %s", (_what, disturb) => {
    const MOVED = `.nb/nb.db, .nb/nb.db-wal or .nb/nb.db-shm was moved, deleted or hard-linked while the notebook was open, and undoing that doesn't help. ${ADVICE}`;

    test("no client can join or run a cell, and each is told what helps", async () => {
      const { session, client, kernel, db, run, nb } = setupProject();
      run("c1", 1, "one");
      disturb(join(nb, "nb.db"));
      await givenUp(db);
      expect(() => session.join(new FakeClient())).toThrow(new Error(`The notebook's outputs could not be read, because ${MOVED}`));
      client.clear();
      kernel.sent.length = 0;
      session.apply(client, { type: "run", cellIds: ["c1"] });
      const message = `The code was not run, because ${MOVED}`;
      expect(client.got).toEqual([
        { type: "rejected", op: { type: "run", cellIds: ["c1"] }, message },
        { type: "kernel", state: "idle", message },
      ]);
      expect(kernel.sent).toEqual([]);
    });

    test("a run during which that happens keeps its status, and clients are told once what helps", async () => {
      const { session, client, kernel, db, nb } = setupProject();
      session.apply(client, { type: "run", cellIds: ["c1"] });
      disturb(join(nb, "nb.db"));
      await givenUp(db);
      client.clear();
      print(kernel);
      done(kernel);
      const message = `The cell's run may not have been recorded, because ${MOVED}`;
      expect(client.got).toContainEqual({ type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [], unrecorded: message });
      expect(kernelMessages(client)).toEqual([
        { type: "kernel", state: "busy", message },
        { type: "kernel", state: "idle", message },
      ]);
    });
  });

  test.skipIf(process.platform !== "darwin")("moved away and back where nb.db links to, in a folder then closed to nb: the cause is still told", async () => {
    const { project, file } = linkedProject();
    const { session, db, run } = setup(openDb(dbPath(project)));
    run("c1", 1, "one");
    moveAndReturn(file);
    setMode(join(project, "vault/sub"), 0);
    await givenUp(db);
    expect(() => session.join(new FakeClient())).toThrow("because .nb/nb.db, .nb/nb.db-wal or .nb/nb.db-shm was moved, deleted or hard-linked");
  });
});
