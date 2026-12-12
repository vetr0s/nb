// The output history of a cell: the code each run keeps, and the `history` op that answers with the runs of a cell and of
// the versions it was edited from.
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DisplayMessage, ErrorMessage, ExecuteRequest, KernelMessage, KernelRequest, ServerBroadcast, StreamMessage } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { cellHash, Session, type SessionKernel } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const NOTEBOOK = "# %%\na = 1\n\n# %% [md]\n# Notes\n\n# %%\nc = 3\n";

/** What a kernel says about a run, without the run's id. */
type Said<M = StreamMessage | DisplayMessage | ErrorMessage> = M extends unknown ? Omit<M, "exec_id"> : never;

/** A kernel that says what the test tells it to about the run asked for last. */
class FakeKernel implements SessionKernel {
  private listener: (message: KernelMessage) => void = () => {};
  readonly ready = true;
  readonly ran: ExecuteRequest[] = [];

  send(request: KernelRequest): void {
    if (request.type === "execute") this.ran.push(request);
  }
  onMessage(listener: typeof this.listener): () => void {
    this.listener = listener;
    return () => {};
  }
  onExit(): () => void {
    return () => {};
  }
  interrupt(): void {}
  async restart(): Promise<undefined> {}
  async stop(): Promise<void> {}
  async shutdown(): Promise<void> {}

  /** Send these outputs of the last run, then end it. */
  end(...said: readonly Said[]): void {
    const exec_id = this.ran.at(-1)?.exec_id ?? "";
    for (const message of said) this.listener({ ...message, exec_id } as KernelMessage);
    this.listener({ type: "done", exec_id, status: "ok", reads: [] });
  }
}

interface Setup {
  session: Session;
  /** Sends the ops. */
  a: FakeClient;
  b: FakeClient;
  kernel: FakeKernel;
  db: Database;
  /** Make it this time, in unix milliseconds. */
  at: (time: number) => void;
  edit: (cellId: string, source: string) => void;
  /** Run a cell, and end the run with these outputs. */
  run: (cellId: string, ...said: readonly Said[]) => void;
  /** What `a` gets, and only it, for a `history` op. */
  history: (cellId: string) => ServerBroadcast[];
}

function setup(db: Database = openDb(":memory:")): Setup {
  const kernel = new FakeKernel();
  let time = 1_000;
  const session = new Session({ project: tmpdir(), path: "demo.nb.py", text: NOTEBOOK, kernel, db, now: () => time });
  cleanups.push(() => db.close());
  cleanups.push(() => session.stopWatching());
  const a = new FakeClient();
  const b = new FakeClient();
  session.join(a);
  session.join(b);
  return {
    session,
    a,
    b,
    kernel,
    db,
    at: (next) => {
      time = next;
    },
    edit: (cellId, source) => session.apply(a, { type: "edit", cellId, source, version: 0 }),
    run: (cellId, ...said) => {
      session.apply(a, { type: "run", cellIds: [cellId] });
      kernel.end(...said);
    },
    history: (cellId) => {
      a.clear();
      b.clear();
      session.apply(a, { type: "history", cellId });
      expect(b.got).toEqual([]);
      return a.got;
    },
  };
}

const hash = (source: string): string => cellHash({ kind: "code", source, attrs: [] });

/** The seqs in the one answer to a `history` op. */
function seqs(answer: readonly ServerBroadcast[]): number[] {
  expect(answer.map(({ type }) => type)).toEqual(["history"]);
  const [history] = answer;
  return history?.type === "history" ? history.versions.map(({ seq }) => seq) : [];
}

test("each run keeps the code it ran", () => {
  const { session, a, kernel, db, run } = setup();
  run("c1");
  session.apply(a, { type: "scratch", source: "s = 1\n" });
  kernel.end();
  session.reload(session.text().replace("a = 1", "a = 100")); // re-runs it
  kernel.end();
  expect(db.query("SELECT source FROM runs ORDER BY seq").values()).toEqual([["a = 1\n"], ["s = 1\n"], ["a = 100\n"]]);
});

test("the answer lists the runs of the cell and of the versions it came from, to the sender only", () => {
  const { session, a, kernel, at, edit, run, history } = setup();
  const picture = [{ mime: "image/png", blob: "ab".repeat(32) }, { mime: "text/plain", text: "<Picture 480x320>" }] as const;
  const traceback = ["Traceback (most recent call last):\n", "ModuleNotFoundError: No module named 'yaml'\n"];
  at(1_000);
  run("c1", { type: "stream", name: "stdout", text: "one\n" });
  edit("c1", "a = 2\n");
  at(2_000);
  run("c1", { type: "error", ename: "ModuleNotFoundError", evalue: "No module named 'yaml'", traceback });
  run("c3"); // another cell
  edit("c1", "a = 3");
  at(3_000);
  run("c1", { type: "display", data: picture });
  session.apply(a, { type: "run", cellIds: ["c1"] }); // still running
  expect(kernel.ran).toHaveLength(5);
  expect(history("c1")).toEqual([
    {
      type: "history",
      cellId: "c1",
      versions: [
        { seq: 1, at: 1_000, source: "a = 1\n", outputs: [{ kind: "stream", name: "stdout", text: "one\n" }] },
        {
          seq: 2,
          at: 2_000,
          source: "a = 2\n",
          outputs: [{ kind: "error", ename: "ModuleNotFoundError", evalue: "No module named 'yaml'", traceback: [traceback.join("")] }],
        },
        { seq: 4, at: 3_000, source: "a = 3", outputs: [{ kind: "display", data: picture }] },
      ],
    },
  ]);
  expect(seqs(history("c3"))).toEqual([3]);
});

test("loops in the lineage end", () => {
  const { db, edit, run, history } = setup();
  run("c1");
  edit("c1", "a = 10\n");
  edit("c1", "a = 1\n"); // undone
  run("c1");
  edit("c1", "a = 10\n");
  run("c1");
  edit("c1", "a = 1\n"); // undone after a run
  run("c1");
  const [one, ten] = [hash("a = 1"), hash("a = 10")];
  expect(db.query("SELECT old_hash, new_hash FROM lineage ORDER BY id").values()).toEqual([[one, one], [one, ten], [ten, one]]);
  expect(seqs(history("c1"))).toEqual([1, 2, 3, 4]);
});

test("a blank cell has no history", () => {
  const { session, a, db, edit, run, history } = setup();
  run("c1");
  edit("c3", "\n");
  run("c3");
  db.run("INSERT INTO lineage (notebook, old_hash, new_hash, at) VALUES ('demo.nb.py', ?, ?, 5)", [hash("a = 1"), hash("")]);
  session.apply(a, { type: "insert", after: "c3", kind: "code", source: "" });
  for (const cellId of ["c3", "c4"]) expect(seqs(history(cellId))).toEqual([]);
});

/** A path for a database that another connection can lock. */
function dbFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "nb-history-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "nb.db");
}

test("an edit whose link could not be stored yet leads back too", () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => log.mockRestore());
  const path = dbFile();
  const { edit, run, history } = setup(openDb(path));
  run("c1");
  const other = new Database(path);
  cleanups.push(() => other.close());
  other.run("BEGIN IMMEDIATE");
  edit("c1", "a = 2\n");
  other.run("ROLLBACK");
  expect(log.mock.calls.flat()).toEqual([expect.stringContaining("locked")]);
  expect(seqs(history("c1"))).toEqual([1]);
});

test("the op is refused for an unknown cell, a markdown cell and a lost database", () => {
  const path = dbFile();
  const { db, run, history } = setup(openDb(path));
  run("c1");
  const refused = (cellId: string, message: string): ServerBroadcast[] => [{ type: "rejected", op: { type: "history", cellId }, message: expect.stringContaining(message) }];
  expect(history("c99")).toEqual(refused("c99", "Cell c99 no longer exists"));
  expect(history("c2")).toEqual(refused("c2", "Cell c2 is markdown"));
  db.run("ALTER TABLE outputs RENAME TO gone");
  expect(history("c1")).toEqual(refused("c1", "could not be read from .nb/nb.db: no such table: outputs. Fix this"));
  rmSync(path);
  expect(history("c1")).toEqual(refused("c1", "The output history could not be read, because .nb/nb.db was deleted or replaced"));
});
