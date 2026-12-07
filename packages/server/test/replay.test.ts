// What a client that joins late is sent about earlier runs: outputs come from SQLite,
// and variables only from the kernel that still holds them (#83, #93).
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KernelMessage, Output, ServerBroadcast } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { Session, type SessionKernel } from "../src/session/session.ts";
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

  send(): void {}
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

function setup(db: Database = openDb(":memory:")): Setup {
  cleanups.push(() => db.close());
  const kernel = new FakeKernel();
  const session = new Session({ path: "demo.nb.py", text: NOTEBOOK, kernel, db });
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

/** What a client that joins now gets after the snapshot and the kernel state. */
function replay(session: Session): ServerBroadcast[] {
  const late = new FakeClient();
  session.join(late)();
  return late.got.slice(2);
}

const started = (cellId: string, seq: number): ServerBroadcast => ({ type: "runStarted", cellId, seq });
const printed = (cellId: string, seq: number, text: string): ServerBroadcast => ({
  type: "output",
  cellId,
  seq,
  output: { kind: "stream", name: "stdout", text },
});
const finished = (cellId: string, seq: number): ServerBroadcast => ({ type: "runFinished", cellId, seq, status: "ok", reads: [] });
const vars = (cellId: string): ServerBroadcast => ({ type: "vars", cellId, vars: VARS });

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

  for (const failure of [undefined, "Python was not found."]) {
    test(`a restart that ${failure === undefined ? "works" : "fails"} drops the old variables and keeps the outputs (#83)`, async () => {
      const { session, client, kernel, run } = setup();
      run("c1", 1, "one");
      expect(replay(session)).toContainEqual(vars("c1"));
      kernel.restartFailure = failure;
      const over = client.next((m) => m.type === "kernel" && m.state === (failure === undefined ? "idle" : "dead"));
      session.apply(client, { type: "restart" });
      const kept = [started("c1", 1), printed("c1", 1, "one"), finished("c1", 1)];
      expect(replay(session)).toEqual(kept); // while it restarts
      await over;
      expect(replay(session)).toEqual(kept);
      if (failure !== undefined) return;
      run("c2", 2, "two");
      expect(replay(session)).toEqual([...kept, started("c2", 2), printed("c2", 2, "two"), vars("c2"), finished("c2", 2)]);
    });
  }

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
    ]);
  });

  test("a run whose end could not be recorded still replays as finished", async () => {
    const { session, client, db } = setup();
    session.apply(client, { type: "run", cellIds: ["c1"] });
    db.run("CREATE TRIGGER full BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    const idle = client.next((m) => m.type === "kernel" && m.state === "idle");
    session.apply(client, { type: "restart" });
    await idle;
    expect(replay(session)).toEqual([started("c1", 1), { type: "runFinished", cellId: "c1", seq: 1, status: "interrupted", reads: [] }]);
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
      finished("c1", 1),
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
    session.apply(client, { type: "edit", cellId: "c2", source: "y\n" });
    expect(late.got).toEqual([]); // no snapshot either: the server sends openFailed instead
  });
});
