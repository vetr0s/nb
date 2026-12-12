// The links between the versions of a cell, with which its output history follows it across edits (#94).
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAttr } from "@nb/format";
import type { KernelMessage, KernelRequest } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { Session, cellHash, type SessionKernel } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const NOTEBOOK = "# %%\na = 1\n\n# %%\nb = 2\n\n# %%\nc = 3\n";

interface Setup {
  session: Session;
  client: FakeClient;
  db: Database;
  edit: (cellId: string, source: string, version?: number) => void;
  run: (cellId: string) => void;
  /** Reload the notebook with `from` replaced by `to`. */
  outside: (from: string, to: string) => void;
}

/** A notebook whose kernel ends each run at once, or never. */
function setup({ db = openDb(":memory:"), endsRuns = true, text = NOTEBOOK } = {}): Setup {
  let say: (message: KernelMessage) => void = () => {};
  const kernel: SessionKernel = {
    ready: true,
    send: (request: KernelRequest) => {
      if (endsRuns && request.type === "execute") say({ type: "done", exec_id: request.exec_id, status: "ok", reads: [] });
    },
    onMessage: (listener) => {
      say = listener;
      return () => {};
    },
    onExit: () => () => {},
    interrupt: () => {},
    restart: async () => undefined,
    stop: async () => {},
    shutdown: async () => {},
  };
  const session = new Session({ project: tmpdir(), path: "demo.nb.py", text, kernel, db });
  cleanups.push(() => db.close());
  cleanups.push(() => session.stopWatching());
  const client = new FakeClient();
  session.join(client);
  return {
    session,
    client,
    db,
    edit: (cellId, source, version = 0) => session.apply(client, { type: "edit", cellId, source, version }),
    run: (cellId) => session.apply(client, { type: "run", cellIds: [cellId] }),
    outside: (from, to) => session.reload(session.text().replace(from, to)),
  };
}

/** The same with the database in a file, which another program can lock. */
function onDisk(options: { endsRuns?: boolean } = {}): Setup & { path: string; whileLocked: (act: () => void) => void } {
  const dir = mkdtempSync(join(tmpdir(), "nb-lineage-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "nb.db");
  const notebook = setup({ ...options, db: openDb(path) });
  const other = new Database(path);
  cleanups.push(() => other.close());
  const whileLocked = (act: () => void): void => {
    other.run("BEGIN IMMEDIATE");
    act();
    other.run("ROLLBACK");
  };
  return { ...notebook, path, whileLocked };
}

/** What the server logs, kept out of the test's output. */
function quietLog(): Mock<typeof console.error> {
  const log = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => log.mockRestore());
  return log;
}

const hash = (source: string, pin?: string): string =>
  cellHash({ kind: "code", source, attrs: pin === undefined ? [] : [{ key: "pin", value: pin, raw: `pin=${pin}` }] });

/** The links stored, oldest first. */
const links = (db: Database): unknown[] => db.query("SELECT old_hash, new_hash FROM lineage ORDER BY id").values();

/** The runs of a cell with this source and of the versions it was edited from. */
function history(db: Database, source: string): number[] {
  const rows = db.query<{ seq: number }, [string]>(`
    WITH RECURSIVE version (hash) AS (
      SELECT ? UNION SELECT old_hash FROM lineage JOIN version ON new_hash = hash WHERE notebook = 'demo.nb.py'
    )
    SELECT seq FROM runs WHERE cell_hash IN version ORDER BY seq`);
  return rows.all(hash(source)).map(({ seq }) => seq);
}

describe("an outside edit", () => {
  test("links the edited cells, and no cell that was kept, moved, added or removed", () => {
    const { session, db } = setup();
    const before = Date.now();
    session.reload("# %%\nc = 3\n\n# %%\na = 100\n\n# %%\nnew = 4\n\n# %%\nother = 5\n");
    expect(links(db)).toEqual([[hash("a = 1"), hash("a = 100")], [hash("b = 2"), hash("new = 4")]]);
    session.reload("# %%\nc = 3\n\n# %%\na = 100\n");
    expect(links(db)).toHaveLength(2);
    const { notebook, at } = db.query<{ notebook: string; at: number }, []>("SELECT notebook, at FROM lineage").get() ?? {};
    expect(notebook).toBe("demo.nb.py");
    expect(at).toBeWithin(before, Date.now() + 1);
  });

  test("links a changed pin, which is part of the hash, but no other marker attribute", () => {
    const { db, outside } = setup();
    outside("# %%\nb", "# %% hide\nb");
    expect(links(db)).toEqual([]);
    outside("# %% hide\nb", "# %% hide pin=b.svg\nb");
    expect(links(db)).toEqual([[hash("b = 2"), hash("b = 2", "b.svg")]]);
  });

  test("links what the cell was for the clients, so an edit not saved yet stays in between", () => {
    const { session, db, edit } = setup();
    edit("c2", "b = 20\n");
    session.reload(NOTEBOOK.replace("b = 2", "b = 200"));
    expect(session.text()).toContain("# %%\nb = 200\n\n# %%\nb = 20\n"); // both are kept
    expect(links(db)).toEqual([[hash("b = 2"), hash("b = 20")], [hash("b = 20"), hash("b = 200")]]);
  });

  test("keeps the client's source when only the pin changed, and links that", () => {
    const { session, db, edit } = setup();
    edit("c2", "b = 20\n");
    session.reload(NOTEBOOK.replace("# %%\nb", "# %% pin=b.svg\nb"));
    expect(links(db)).toEqual([[hash("b = 2"), hash("b = 20")], [hash("b = 20"), hash("b = 20", "b.svg")]]);
  });

  test("that empties a cell links nothing, as blank cells share a hash", () => {
    const { db, run, outside } = setup();
    run("c1");
    outside("a = 1", ""); // re-runs it
    expect(history(db, "")).toEqual([2]);
    expect(links(db)).toEqual([]);
  });

  test("that keeps a cell doesn't end the link of what a client has edited there", () => {
    const { session, db, edit } = setup();
    edit("c1", "a = 10\n");
    session.reload(NOTEBOOK.replace("b = 2", "b = 20")); // the edit of c1 isn't saved yet
    edit("c1", "a = 100\n");
    expect(links(db)).toEqual([[hash("a = 1"), hash("a = 100")], [hash("b = 2"), hash("b = 20")]]);
  });

  test("links a cell that a client deleted and the edit brings back", () => {
    const { session, client, db } = setup();
    session.apply(client, { type: "delete", cellId: "c2" });
    session.reload(NOTEBOOK.replace("b = 2", "b = 200"));
    expect(links(db)).toEqual([[hash("b = 2"), hash("b = 200")]]);
  });
});

describe("a client's edit", () => {
  test("is linked", () => {
    const { db, edit } = setup();
    edit("c1", "a = 10\n");
    expect(links(db)).toEqual([[hash("a = 1"), hash("a = 10")]]);
  });

  test("that leaves the hash as it was is not linked", () => {
    const { db, edit } = setup();
    edit("c1", "a = 1\n");
    edit("c1", "a = 1");
    expect(links(db)).toEqual([]);
  });

  test("links a cell pinned by a client", () => {
    const { session, client, db, run } = setup();
    session.apply(client, { type: "pin", cellId: "c2", path: "b.svg", size: null });
    session.apply(client, { type: "pin", cellId: "c2", path: "b.svg", size: "8x5" });
    const sized = cellHash({ kind: "code", source: "b = 2", attrs: [makeAttr("pin", "b.svg"), makeAttr("pin-size", "8x5")] });
    expect(links(db)).toEqual([[hash("b = 2"), sized]]);
    run("c2");
    session.apply(client, { type: "pin", cellId: "c2", path: null, size: null });
    expect(links(db)).toEqual([[hash("b = 2"), sized], [sized, hash("b = 2")]]);
    // The hash of a pin without a size is as it was before pins had sizes, else its outputs would be lost.
    expect(hash("b = 2", "b.svg")).toBe(createHash("sha256").update("code\nb.svg\nb = 2").digest("hex"));
    expect(hash("b = 2", "b.svg")).not.toBe(sized);
  });

  test("that goes on until the cell runs is one link", () => {
    const { db, edit, run } = setup();
    for (const source of ["a = ", "a", "a = 1", "a = 10"]) edit("c1", source);
    edit("c2", "b = 20");
    edit("c1", "a = 100");
    expect(links(db)).toEqual([[hash("a = 1"), hash("a = 100")], [hash("b = 2"), hash("b = 20")]]);
    run("c1");
    edit("c1", "a = 1000");
    expect(links(db).at(-1)).toEqual([hash("a = 100"), hash("a = 1000")]);
    expect(links(db)).toHaveLength(3);
  });

  test("that is undone leaves no link to what it passed through", () => {
    const { db, edit, run } = setup();
    run("c1");
    run("c2");
    edit("c1", "b = 2"); // the source of c2
    edit("c1", "a = 1");
    expect(history(db, "b = 2")).toEqual([2]);
  });

  test("made while a run of the cell is queued leaves the link to the version that runs", () => {
    const { db, edit, run } = setup({ endsRuns: false });
    run("c1");
    edit("c2", "b = 20");
    run("c2");
    edit("c2", "b = 200");
    expect(links(db)).toEqual([[hash("b = 2"), hash("b = 20")], [hash("b = 20"), hash("b = 200")]]);
  });

  test("made on both sides leaves the link to the version that the outside edit runs", () => {
    const { session, db, edit } = setup();
    edit("c2", "b = 20\n");
    session.reload(NOTEBOOK.replace("b = 2", "b = 20"));
    edit("c2", "b = 200\n", 1);
    expect(links(db)).toEqual([[hash("b = 2"), hash("b = 20")], [hash("b = 20"), hash("b = 200")]]);
  });

  test("a late edit's cell has the history of the cell it was made in", () => {
    const { db, edit, run, outside } = setup();
    run("c2");
    outside("b = 2", "b = 20"); // re-runs it
    edit("c2", "late1\n");
    expect(links(db).at(-1)).toEqual([hash("b = 2"), hash("late1")]);
    edit("c2", "late2\n");
    expect(links(db)).toEqual([[hash("b = 2"), hash("b = 20")], [hash("b = 2"), hash("late2")]]);
    expect(history(db, "late2")).toEqual([1]);
  });

  test("against a version the file never changed the cell in is not late, whatever version it names", () => {
    const { session, db, edit, run } = setup();
    const log = quietLog();
    edit("c1", "x\n", -1);
    run("c2");
    edit("c2", "b = 3\n");
    edit("c2", "b = 4\n");
    expect(session.text()).toBe(NOTEBOOK.replace("a = 1", "x").replace("b = 2", "b = 4"));
    expect(links(db)).toEqual([[hash("a = 1"), hash("x")], [hash("b = 2"), hash("b = 4")]]);
    expect(log).not.toHaveBeenCalled();
  });

  test("of a cell that was blank is not linked, as blank cells share a hash", () => {
    const { session, client, db, edit, run } = setup();
    run("c1");
    edit("c1", "\n");
    run("c1");
    session.apply(client, { type: "insert", after: "c3", kind: "code", source: "" });
    for (const source of ["n", "new", "new = 1"]) edit("c4", source);
    run("c4");
    expect(history(db, "new = 1")).toEqual([3]);
  });

  test("that empties a cell is not linked until more is typed there", () => {
    const { session, client, db, edit, run } = setup();
    run("c1");
    run("c2");
    edit("c1", "a = "); // stored
    edit("c1", "");
    session.apply(client, { type: "delete", cellId: "c1" });
    edit("c2", "\n");
    session.apply(client, { type: "insert", after: "c3", kind: "code", source: "" });
    expect(history(db, "")).toEqual([]);
    edit("c2", "b = 20");
    expect(history(db, "b = 20")).toEqual([2]);
  });

  test("whose link can't be stored still happens, as does an outside edit", () => {
    const { session, client, db, edit } = setup();
    const log = quietLog();
    db.run("CREATE TRIGGER full BEFORE INSERT ON lineage BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    client.clear();
    edit("c1", "a = 10\n");
    expect(client.got).toEqual([{ type: "cellEdited", cellId: "c1", source: "a = 10\n" }]);
    session.reload(NOTEBOOK.replace("a = 1", "a = 10").replace("b = 2", "b = 20"));
    expect(session.text()).toContain("b = 20");
    expect(log.mock.calls.flat()).toEqual(Array(2).fill(expect.stringContaining("disk is full")));
  });

  test("doesn't wait for a database that another program locked, and the next one links from the same version", () => {
    const log = quietLog();
    const { db, edit, whileLocked } = onDisk();
    whileLocked(() => {
      const start = performance.now();
      edit("c1", "a = 10");
      expect(performance.now() - start).toBeLessThan(2500); // a wait takes 5 s
    });
    expect(log.mock.calls.flat()).toEqual([expect.stringContaining("locked")]);
    edit("c1", "a = 100");
    expect(links(db)).toEqual([[hash("a = 1"), hash("a = 100")]]);
    expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
  });

  test("that can't be linked at first is linked when the cell runs", () => {
    quietLog();
    const { db, edit, run, whileLocked } = onDisk();
    run("c1");
    run("c2");
    edit("c1", "b = 2"); // the source of c2, and stored
    whileLocked(() => edit("c1", "x = 49"));
    run("c1");
    expect(history(db, "x = 49")).toEqual([1, 3]);
    expect(history(db, "b = 2")).toEqual([2]);
  });

  test("that can't be linked when a run of the cell is queued either is linked later", () => {
    quietLog();
    const { db, edit, run, whileLocked } = onDisk({ endsRuns: false });
    run("c1");
    whileLocked(() => {
      edit("c2", "b = 20");
      run("c2");
    });
    edit("c2", "b = 200");
    expect(links(db)).toEqual([[hash("b = 2"), hash("b = 20")], [hash("b = 20"), hash("b = 200")]]);
  });

  test("that can't be linked at first and is undone stores nothing", () => {
    quietLog();
    const { db, edit, whileLocked } = onDisk();
    whileLocked(() => edit("c1", "a = 10"));
    edit("c1", "a = 1");
    expect(links(db)).toEqual([]);
  });

  test("writes nothing once a file of the database is lost, as that could destroy it", () => {
    const log = quietLog();
    const { db, edit, outside, path } = onDisk();
    const write = spyOn(db, "run");
    rmSync(`${path}-shm`);
    edit("c1", "a = 10");
    outside("b = 2", "b = 20");
    expect(write).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled(); // Apple's SQLite refuses a write by itself, which is logged
  });
});

test("output history follows a cell through client edits, outside edits and an undo, and into no other cell", () => {
  const { db, edit, run, outside } = setup();
  run("c1");
  run("c2");
  edit("c1", "a = 10\n");
  run("c1");
  outside("a = 10", "a = 100"); // re-runs it
  edit("c1", "a = 1\n", 1);
  run("c1");
  edit("c1", "b = 2\n", 1); // passes through another cell's source
  edit("c1", "a = 7\n", 1);
  run("c1");
  expect(history(db, "a = 7")).toEqual([1, 3, 4, 5, 6]);
  expect(history(db, "b = 2")).toEqual([2]);
});
