// File history: each save of the notebook is kept in SQLite, the `fileHistory` op lists the versions, and `restore`
// makes one of them the notebook again.
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test, type Mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecuteRequest, KernelMessage, KernelRequest, ServerBroadcast } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { NotebookFile, textHash } from "../src/session/file.ts";
import { Session, type SessionKernel } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const NOTEBOOK = "# %%\na = 1\n\n# %%\nb = 2\n\n# %%\nc = 3\n";

/** A kernel that ends the last run when the test says so. */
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

  end(): void {
    const exec_id = this.ran.at(-1)?.exec_id ?? "";
    this.listener({ type: "stream", exec_id, name: "stdout", text: "ran\n" });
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
  /** The notebook file. */
  path: string;
  /** Make it this time, in unix milliseconds. */
  at: (time: number) => void;
  edit: (cellId: string, source: string) => void;
  /** The rows of `file_history`, oldest first, as [saved_at, content]. Each hash is checked. */
  rows: () => [number, string][];
  /** What `a`, and only it, gets for this op. */
  answer: (op: { type: "fileHistory" } | { type: "restore"; id: number }) => ServerBroadcast[];
}

async function setup(db: Database = openDb(":memory:")): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "nb-file-history-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "demo.nb.py");
  writeFileSync(path, NOTEBOOK);
  const file = new NotebookFile(path);
  const kernel = new FakeKernel();
  let time = 1_000;
  const session = new Session({ project: dir, path: "demo.nb.py", text: await file.read(), kernel, db, now: () => time });
  cleanups.push(() => db.close());
  cleanups.push(() => session.stopWatching());
  session.follow(file);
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
    path,
    at: (next) => {
      time = next;
    },
    edit: (cellId, source) => session.apply(a, { type: "edit", cellId, source, version: 0 }),
    rows: () => {
      const rows = db.query<{ path: string; at: number; hash: string; content: string }, []>("SELECT path, saved_at AS at, hash, content FROM file_history ORDER BY id").all();
      for (const row of rows) expect([row.path, row.hash]).toEqual(["demo.nb.py", textHash(row.content)]);
      return rows.map(({ at, content }) => [at, content]);
    },
    answer: (op) => {
      a.clear();
      b.clear();
      session.apply(a, op);
      expect(b.got.filter(({ type }) => type === "fileHistory" || type === "rejected")).toEqual([]);
      return a.got.filter(({ type }) => type === "fileHistory" || type === "rejected");
    },
  };
}

async function fileBecomes(path: string, text: string): Promise<void> {
  const deadline = performance.now() + 4000;
  while (readFileSync(path, "utf8") !== text && performance.now() < deadline) await Bun.sleep(5);
  expect(readFileSync(path, "utf8")).toBe(text);
}

/** Waits for `rows` to give `expected`, as a version is kept once its save is done. */
async function rowsBecome(rows: () => [number, string][], expected: [number, string][]): Promise<void> {
  const deadline = performance.now() + 4000;
  while (!Bun.deepEquals(rows(), expected) && performance.now() < deadline) await Bun.sleep(5);
  expect(rows()).toEqual(expected);
}

/** A session on an `nb.db` file, and a second connection to it that can lock it. Logs are kept out of the test's output. */
async function lockable(): Promise<Setup & { other: Database; log: Mock<typeof console.error> }> {
  const log = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => log.mockRestore());
  const dir = mkdtempSync(join(tmpdir(), "nb-file-history-db-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const setUp = await setup(openDb(join(dir, "nb.db")));
  const other = new Database(join(dir, "nb.db"));
  cleanups.push(() => other.close());
  return { ...setUp, other, log };
}

/** Waits for `log` to have said `count` times that a text was not kept in the file history. */
async function unkeptLogged(log: Mock<typeof console.error>, count: number): Promise<void> {
  const lines = (): string[] => log.mock.calls.flat().filter((line) => String(line).includes("not kept in its file history")).map(String);
  const deadline = performance.now() + 4000;
  while (lines().length < count && performance.now() < deadline) await Bun.sleep(5);
  expect(lines()).toEqual(Array.from({ length: count }, () => expect.stringContaining("database is locked")));
}

/** The notebook of these three code cells. */
const notebook = (a: string, b: string, c: string, ...more: string[]): string => [a, b, c, ...more].map((source) => `# %%\n${source}\n`).join("\n");

test("each save is kept, after the opened text it replaced, and saves less than a minute after the first of a row replace it", async () => {
  const { at, edit, path, rows } = await setup();
  expect(rows()).toEqual([]); // opening saves nothing
  at(10_000);
  edit("c1", "a = 10\n");
  await fileBecomes(path, notebook("a = 10", "b = 2", "c = 3"));
  await rowsBecome(rows, [[10_000, NOTEBOOK], [10_000, notebook("a = 10", "b = 2", "c = 3")]]);
  at(69_999);
  edit("c2", "b = 20\n");
  await rowsBecome(rows, [[10_000, NOTEBOOK], [69_999, notebook("a = 10", "b = 20", "c = 3")]]);
  at(70_000);
  edit("c3", "c = 30\n");
  await rowsBecome(rows, [
    [10_000, NOTEBOOK],
    [69_999, notebook("a = 10", "b = 20", "c = 3")],
    [70_000, notebook("a = 10", "b = 20", "c = 30")],
  ]);
  await fileBecomes(path, notebook("a = 10", "b = 20", "c = 30"));
});

test("a cell deleted in the first minute after opening can be restored from the opened text", async () => {
  const { session, a, at, edit, path, rows, answer } = await setup();
  at(2_000);
  edit("c1", "a = 10\n");
  await fileBecomes(path, notebook("a = 10", "b = 2", "c = 3"));
  at(3_000);
  session.apply(a, { type: "delete", cellId: "c2" });
  const edited = "# %%\na = 10\n\n# %%\nc = 3\n";
  await fileBecomes(path, edited);
  await rowsBecome(rows, [[2_000, NOTEBOOK], [3_000, edited]]);
  expect(answer({ type: "restore", id: 1 })).toEqual([]);
  await fileBecomes(path, NOTEBOOK);
});

test("an outside edit ends the row, and is kept once a save replaces it", async () => {
  const { session, at, edit, path, rows } = await setup();
  at(10_000);
  edit("c1", "a = 10\n");
  await rowsBecome(rows, [[10_000, NOTEBOOK], [10_000, notebook("a = 10", "b = 2", "c = 3")]]);
  const outside = notebook("a = 10", "b = 2", "c = 33");
  writeFileSync(path, outside);
  await session.checkFile();
  at(20_000);
  edit("c2", "b = 20\n");
  await rowsBecome(rows, [
    [10_000, NOTEBOOK],
    [10_000, notebook("a = 10", "b = 2", "c = 3")],
    [20_000, outside],
    [20_000, notebook("a = 10", "b = 20", "c = 33")],
  ]);
});

test("an opened text that a save replaced while nb.db was locked is kept by the next save", async () => {
  const { session, a, at, edit, path, rows, other, log } = await lockable();
  other.exec("BEGIN IMMEDIATE");
  at(2_000);
  edit("c1", "a = 10\n");
  await fileBecomes(path, notebook("a = 10", "b = 2", "c = 3"));
  await unkeptLogged(log, 2); // the opened text, and the saved one
  other.exec("ROLLBACK");
  at(3_000);
  session.apply(a, { type: "delete", cellId: "c2" });
  await rowsBecome(rows, [[3_000, NOTEBOOK], [3_000, "# %%\na = 10\n\n# %%\nc = 3\n"]]);
});

test("an outside edit before the next save doesn't drop an opened text that nb.db couldn't take", async () => {
  const { session, at, edit, path, rows, other, log } = await lockable();
  other.exec("BEGIN IMMEDIATE");
  at(2_000);
  edit("c1", "a = 10\n");
  await fileBecomes(path, notebook("a = 10", "b = 2", "c = 3"));
  await unkeptLogged(log, 2);
  other.exec("ROLLBACK"); // else the re-run that the outside edit starts waits for the lock
  const outside = notebook("a = 10", "b = 2", "c = 33");
  writeFileSync(path, outside);
  await session.checkFile();
  other.exec("BEGIN IMMEDIATE");
  edit("c2", "b = 20\n");
  await fileBecomes(path, notebook("a = 10", "b = 20", "c = 33"));
  await unkeptLogged(log, 4);
  other.exec("ROLLBACK");
  at(3_000);
  edit("c1", "a = 100\n");
  await rowsBecome(rows, [[3_000, NOTEBOOK], [3_000, outside], [3_000, notebook("a = 100", "b = 20", "c = 33")]]);
});

test("an opened text that is already the latest version isn't kept twice", async () => {
  const { at, edit, rows, db } = await setup();
  db.run("INSERT INTO file_history (path, saved_at, hash, content) VALUES ('demo.nb.py', 5, ?, ?)", [textHash(NOTEBOOK), NOTEBOOK]);
  at(10_000);
  edit("c1", "a = 10\n");
  await rowsBecome(rows, [[5, NOTEBOOK], [10_000, notebook("a = 10", "b = 2", "c = 3")]]);
});

test("the fileHistory op tells only its sender the notebook's saved versions, oldest first", async () => {
  const { db, answer } = await setup();
  expect(answer({ type: "fileHistory" })).toEqual([{ type: "fileHistory", versions: [] }]);
  for (const [path, at] of [["demo.nb.py", 5_000], ["other.nb.py", 6_000], ["demo.nb.py", 7_000]] as const) {
    db.run("INSERT INTO file_history (path, saved_at, hash, content) VALUES (?, ?, 'h', 'x')", [path, at]);
  }
  expect(answer({ type: "fileHistory" })).toEqual([{ type: "fileHistory", versions: [{ id: 1, at: 5_000 }, { id: 3, at: 7_000 }] }]);
});

test("a restore makes the notebook a saved version again, as edits would, and runs nothing", async () => {
  const { session, a, b, kernel, at, edit, path, rows, answer } = await setup();
  at(10_000);
  edit("c3", "c = 30\n");
  const saved = notebook("a = 1", "b = 2", "c = 30");
  await rowsBecome(rows, [[10_000, NOTEBOOK], [10_000, saved]]);
  at(80_000);
  edit("c1", "a = 100\n");
  session.apply(a, { type: "insert", after: "c3", kind: "code", source: "d = 4\n" });
  const replaced = notebook("a = 100", "b = 2", "c = 30", "d = 4");
  await rowsBecome(rows, [[10_000, NOTEBOOK], [10_000, saved], [80_000, replaced]]);
  for (const cellId of ["c1", "c2", "c3", "c4"]) {
    session.apply(a, { type: "run", cellIds: [cellId] });
    kernel.end();
  }

  at(90_000);
  b.clear();
  expect(answer({ type: "restore", id: 2 })).toEqual([]);
  const code = (id: string, source: string) => ({ id, kind: "code", source, attrs: [] }) as const;
  // The cells keep their ids, so their outputs stay, and the cell that the saved version lacks goes.
  expect(b.got[0]).toEqual({ type: "snapshot", protocol: expect.any(Number), path: "demo.nb.py", version: 0, cells: [code("c1", "a = 1\n"), code("c2", "b = 2\n"), code("c3", "c = 30\n")] });
  expect(b.got.filter(({ type }) => type === "freshness")).toEqual([
    { type: "freshness", cells: [{ cellId: "c1", state: "stale" }, { cellId: "c2", state: "order" }, { cellId: "c3", state: "order" }] },
  ]);
  expect(session.shownRuns()).toEqual([1, 2, 3]);
  expect(kernel.ran).toHaveLength(4);
  await fileBecomes(path, saved);
  await rowsBecome(rows, [
    [10_000, NOTEBOOK],
    [10_000, saved],
    [80_000, replaced],
    [90_000, saved],
  ]);
  const late = new FakeClient();
  session.join(late);
  expect(late.got.filter(({ type }) => type === "runStarted").map((m) => m.type === "runStarted" && m.cellId)).toEqual(["c1", "c2", "c3"]);
  // Its output history leads back to the version that the restore replaced.
  a.clear();
  session.apply(a, { type: "history", cellId: "c1" });
  expect(a.got).toMatchObject([{ type: "history", versions: [{ seq: 1, source: "a = 100\n" }] }]);
});

test("a restore brings back a cell that only the saved version has, and the marker of one whose code is the same", async () => {
  const { session, a, b, kernel, db, path, answer } = await setup();
  const kept = "# %%\na = 1\n\n# %%\nz = 0\n\n# %% hide\nb = 2\n\n# %%\nc = 3\n";
  db.run("INSERT INTO file_history (path, saved_at, hash, content) VALUES ('demo.nb.py', 5, 'h', ?)", [kept]);
  for (const cellId of ["c1", "c2", "c3"]) {
    session.apply(a, { type: "run", cellIds: [cellId] });
    kernel.end();
  }
  b.clear();
  expect(answer({ type: "restore", id: 1 })).toEqual([]);
  expect(b.got[0]).toMatchObject({ type: "snapshot", cells: [{ id: "c1" }, { id: "c4", source: "z = 0\n" }, { id: "c2", attrs: [{ key: "hide" }] }, { id: "c3" }] });
  // The new cell changed what ran above the cells below it.
  expect(b.got.filter(({ type }) => type === "freshness")).toEqual([{ type: "freshness", cells: [{ cellId: "c2", state: "order" }, { cellId: "c3", state: "order" }] }]);
  await fileBecomes(path, kept);
});

test("a restore that drops a code cell marks the cells below it, and keeps the version's line endings", async () => {
  const { session, a, b, kernel, db, path, answer } = await setup();
  const kept = "# %%\r\na = 1\r\n\r\n# %%\r\nc = 3\r\n";
  db.run("INSERT INTO file_history (path, saved_at, hash, content) VALUES ('demo.nb.py', 5, 'h', ?)", [kept]);
  for (const cellId of ["c1", "c2", "c3"]) {
    session.apply(a, { type: "run", cellIds: [cellId] });
    kernel.end();
  }
  b.clear();
  expect(answer({ type: "restore", id: 1 })).toEqual([]);
  expect(b.got.filter(({ type }) => type === "freshness")).toEqual([{ type: "freshness", cells: [{ cellId: "c3", state: "order" }] }]);
  await fileBecomes(path, kept);
});

test("a queued run of a cell that a restore drops doesn't run, and its client is told", async () => {
  const { session, a, kernel, db, answer } = await setup();
  db.run("INSERT INTO file_history (path, saved_at, hash, content) VALUES ('demo.nb.py', 5, 'h', '# %%\na = 1\n\n# %%\nc = 3\n')");
  session.apply(a, { type: "run", cellIds: ["c1", "c2"] });
  expect(answer({ type: "restore", id: 1 })).toEqual([
    { type: "rejected", op: { type: "run", cellIds: ["c2"] }, message: "The cell was not run, because it was deleted first. Add it back if you need it." },
  ]);
  kernel.end();
  expect(kernel.ran.map(({ code }) => code)).toEqual(["a = 1\n"]);
});

test("a restore first keeps the text it replaces, which no save had", async () => {
  const { session, at, edit, path, rows, answer } = await setup();
  at(10_000);
  edit("c1", "a = 10\n");
  const saved = notebook("a = 10", "b = 2", "c = 3");
  await rowsBecome(rows, [[10_000, NOTEBOOK], [10_000, saved]]);
  const outside = notebook("a = 10", "b = 2", "c = 33");
  writeFileSync(path, outside);
  await session.checkFile();
  at(20_000);
  expect(answer({ type: "restore", id: 2 })).toEqual([]);
  await fileBecomes(path, saved);
  await rowsBecome(rows, [
    [10_000, NOTEBOOK],
    [10_000, saved],
    [20_000, outside],
    [20_000, saved],
  ]);
});

test("a restore that can't keep the text it replaces is refused and changes nothing", async () => {
  const { session, b, at, edit, path, rows, answer, other } = await lockable();
  at(10_000);
  edit("c1", "a = 10\n");
  const saved = notebook("a = 10", "b = 2", "c = 3");
  await rowsBecome(rows, [[10_000, NOTEBOOK], [10_000, saved]]);
  const outside = notebook("a = 10", "b = 2", "c = 33");
  writeFileSync(path, outside);
  await session.checkFile();
  other.exec("BEGIN IMMEDIATE"); // as a DB browser or a backup may
  at(20_000);
  b.clear();
  expect(answer({ type: "restore", id: 2 })).toEqual([{
    type: "rejected",
    op: { type: "restore", id: 2 },
    message: expect.stringMatching(/^The notebook was not restored, as the text it would replace could not be kept in \.nb\/nb\.db first: .*locked.* Fix this, then restore again\.$/),
  }]);
  expect(b.got).toEqual([]);
  expect(session.text()).toBe(outside);
  other.exec("ROLLBACK");
  await Bun.sleep(100);
  expect(readFileSync(path, "utf8")).toBe(outside);
  expect(rows()).toEqual([[10_000, NOTEBOOK], [10_000, saved]]);
});

test("a restore of a version that the notebook doesn't have is refused, and so are both ops once the database is lost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-file-history-db-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const { db, path, answer } = await setup(openDb(join(dir, "nb.db")));
  db.run("INSERT INTO file_history (path, saved_at, hash, content) VALUES ('other.nb.py', 5, 'h', '# %%\nx = 1\n')");
  for (const id of [1, 2]) {
    expect(answer({ type: "restore", id })).toEqual([
      { type: "rejected", op: { type: "restore", id }, message: `demo.nb.py has no saved version ${id}. Pick one that its file history lists.` },
    ]);
  }
  rmSync(join(dir, "nb.db"));
  for (const op of [{ type: "fileHistory" }, { type: "restore", id: 1 }] as const) {
    expect(answer(op)).toEqual([{ type: "rejected", op, message: expect.stringContaining("The file history could not be read, because .nb/nb.db was deleted or replaced") }]);
  }
  await Bun.sleep(100);
  expect(readFileSync(path, "utf8")).toBe(NOTEBOOK);
});
