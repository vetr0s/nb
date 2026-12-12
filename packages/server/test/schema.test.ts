import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate, openDb, schemaVersion, type Migration } from "../src/db/db.ts";
import { MIGRATIONS } from "../src/db/migrations/index.ts";
import { RunStore } from "../src/session/runs.ts";

const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

function fresh(migrations: readonly Migration[] = MIGRATIONS): Database {
  const db = openDb(":memory:", migrations);
  open.push(db);
  return db;
}

const V1 = MIGRATIONS.slice(0, 1);

function tables(db: Database): string[] {
  return db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name);
}

function addRun(db: Database, seq = 1): void {
  db.run("INSERT INTO runs (seq, notebook, cell_hash, started_at, duration_ms, status) VALUES (?, ?, ?, ?, ?, ?)", [
    seq,
    "iris.nb.py",
    "h1",
    1_765_000_000_000,
    1200,
    "ok",
  ]);
}

describe("schema v1", () => {
  test("creates the v1 tables", () => {
    const db = fresh(V1);
    expect(schemaVersion(db)).toBe(1);
    // sqlite_sequence is SQLite's own table behind AUTOINCREMENT.
    expect(tables(db)).toEqual(["file_history", "lineage", "output_data", "outputs", "pins", "runs", "sqlite_sequence"]);
  });

  test("runs round-trip", () => {
    const db = fresh(V1);
    addRun(db);
    db.run("INSERT INTO runs (seq, notebook, cell_hash, started_at, status) VALUES (2, 'a.nb.py', 'h2', 5, 'running')");
    expect(db.query("SELECT * FROM runs ORDER BY seq").all()).toEqual([
      { seq: 1, notebook: "iris.nb.py", cell_hash: "h1", started_at: 1_765_000_000_000, duration_ms: 1200, status: "ok" },
      { seq: 2, notebook: "a.nb.py", cell_hash: "h2", started_at: 5, duration_ms: null, status: "running" },
    ]);
  });

  test("a run's seq is never reused, even after the newest run is deleted", () => {
    const db = fresh();
    const insert = (): number =>
      Number(db.run("INSERT INTO runs (notebook, cell_hash, started_at, status) VALUES ('a', 'h', 1, 'ok')").lastInsertRowid);
    insert();
    const second = insert();
    db.run("DELETE FROM runs WHERE seq = ?", [second]);
    expect(insert()).toBeGreaterThan(second);
  });

  test("outputs and their data round-trip", () => {
    const db = fresh();
    addRun(db);
    db.run("INSERT INTO outputs (run, idx, kind, name, text) VALUES (1, 0, 'stream', 'stdout', 'hi\n')");
    db.run("INSERT INTO outputs (run, idx, kind) VALUES (1, 1, 'result')");
    db.run("INSERT INTO output_data (run, idx, pos, mime, text) VALUES (1, 1, 0, 'text/html', '<b>x</b>')");
    db.run("INSERT INTO output_data (run, idx, pos, mime, blob) VALUES (1, 1, 1, 'image/png', 'abc123')");
    // A traceback is stored as its entries concatenated as they are.
    const traceback = ["Traceback (most recent call last):\n", '  File "<run-1>", line 1, in <module>\n    f()\n', "ValueError: bad\n"];
    db.run("INSERT INTO outputs (run, idx, kind, ename, evalue, text) VALUES (1, 2, 'error', 'ValueError', 'bad', ?)", [
      traceback.join(""),
    ]);
    expect(db.query("SELECT * FROM outputs ORDER BY idx").all()).toEqual([
      { run: 1, idx: 0, kind: "stream", name: "stdout", ename: null, evalue: null, text: "hi\n" },
      { run: 1, idx: 1, kind: "result", name: null, ename: null, evalue: null, text: null },
      { run: 1, idx: 2, kind: "error", name: null, ename: "ValueError", evalue: "bad", text: traceback.join("") },
    ]);
    expect(db.query("SELECT * FROM output_data ORDER BY pos").all()).toEqual([
      { run: 1, idx: 1, pos: 0, mime: "text/html", text: "<b>x</b>", blob: null },
      { run: 1, idx: 1, pos: 1, mime: "image/png", text: null, blob: "abc123" },
    ]);
  });

  test("lineage, file history and pins round-trip", () => {
    const db = fresh();
    db.run("INSERT INTO lineage (notebook, old_hash, new_hash, at) VALUES ('iris.nb.py', 'h1', 'h2', 10)");
    db.run("INSERT INTO file_history (path, saved_at, hash, content) VALUES ('iris.nb.py', 11, 'f1', '# %%\nx = 1\n')");
    db.run("INSERT INTO pins (path, notebook, cell_hash, status) VALUES ('figures/a.svg', 'iris.nb.py', 'h2', 'pending')");
    db.run(
      "INSERT INTO pins (path, notebook, cell_hash, last_written, status, message) VALUES ('b.png', 'iris.nb.py', 'h3', 12, 'failed', 'No figure.')",
    );
    expect(db.query("SELECT * FROM lineage").all()).toEqual([
      { id: 1, notebook: "iris.nb.py", old_hash: "h1", new_hash: "h2", at: 10 },
    ]);
    expect(db.query("SELECT * FROM file_history").all()).toEqual([
      { id: 1, path: "iris.nb.py", saved_at: 11, hash: "f1", content: "# %%\nx = 1\n" },
    ]);
    expect(db.query("SELECT * FROM pins ORDER BY path").all()).toEqual([
      { path: "b.png", notebook: "iris.nb.py", cell_hash: "h3", last_written: 12, status: "failed", message: "No figure." },
      { path: "figures/a.svg", notebook: "iris.nb.py", cell_hash: "h2", last_written: null, status: "pending", message: null },
    ]);
  });

  test("deleting a run deletes its outputs and their data", () => {
    const db = fresh();
    addRun(db);
    db.run("INSERT INTO outputs (run, idx, kind) VALUES (1, 0, 'display')");
    db.run("INSERT INTO output_data (run, idx, pos, mime, blob) VALUES (1, 0, 0, 'image/png', 'abc')");
    db.run("DELETE FROM runs WHERE seq = 1");
    expect(db.query("SELECT count(*) AS n FROM outputs").get()).toEqual({ n: 0 });
    expect(db.query("SELECT count(*) AS n FROM output_data").get()).toEqual({ n: 0 });
  });

  test("constraints reject rows that don't make sense", () => {
    const db = fresh();
    addRun(db);
    const bad = [
      "INSERT INTO runs (notebook, cell_hash, started_at, status) VALUES ('a', 'h', 1, 'done')",
      "INSERT INTO runs (notebook, cell_hash, started_at, status) VALUES ('a', 'h', 'soon', 'ok')", // STRICT types
      "INSERT INTO outputs (run, idx, kind, text) VALUES (1, 0, 'stream', 'no name')",
      "INSERT INTO outputs (run, idx, kind, ename, evalue) VALUES (1, 0, 'error', 'E', 'no traceback')",
      "INSERT INTO outputs (run, idx, kind, text) VALUES (1, 0, 'result', 'text belongs in output_data')",
      "INSERT INTO outputs (run, idx, kind) VALUES (99, 0, 'result')", // no such run
      "INSERT INTO output_data (run, idx, pos, mime) VALUES (1, 0, 0, 'text/plain')", // no such output
      "INSERT INTO pins (path, notebook, cell_hash, status) VALUES ('p', 'n', 'h', 'failed')", // no message
    ];
    db.run("INSERT INTO outputs (run, idx, kind) VALUES (1, 5, 'result')");
    bad.push("INSERT INTO output_data (run, idx, pos, mime, text, blob) VALUES (1, 5, 0, 'image/png', 'x', 'y')");
    bad.push("INSERT INTO output_data (run, idx, pos, mime) VALUES (1, 5, 0, 'image/png')");
    for (const sql of bad) expect(() => db.run(sql), sql).toThrow();
  });
});

describe("schema v2", () => {
  test("a run keeps the code it ran, and a run from before has none", () => {
    const db = fresh(V1);
    addRun(db);
    migrate(db, MIGRATIONS);
    expect(schemaVersion(db)).toBe(2);
    expect(db.query("SELECT source FROM runs WHERE seq = 1").get()).toEqual({ source: null });
    const seq = new RunStore(db).start("iris.nb.py", "h2", 5, "x = 1\n");
    expect(db.query("SELECT source FROM runs WHERE seq = ?").get(seq)).toEqual({ source: "x = 1\n" });
    expect(db.query("SELECT source FROM runs WHERE seq = ?").get(new RunStore(db).start("iris.nb.py", "h3", 6))).toEqual({ source: null });
  });
});

// #37: migrations run with foreign keys off, so a step can rebuild a table.
describe("migrations and foreign keys", () => {
  const parent: Migration = {
    version: 1,
    name: "parent",
    sql: "CREATE TABLE parent (id INTEGER PRIMARY KEY, label TEXT) STRICT;\nCREATE TABLE child (p INTEGER NOT NULL REFERENCES parent (id)) STRICT;",
  };
  const rebuild: Migration = {
    version: 2,
    name: "rebuild_parent",
    sql: [
      "CREATE TABLE parent_new (id INTEGER PRIMARY KEY, label TEXT NOT NULL DEFAULT '') STRICT;",
      "INSERT INTO parent_new (id, label) SELECT id, coalesce(label, '') FROM parent;",
      "DROP TABLE parent;",
      "ALTER TABLE parent_new RENAME TO parent;",
    ].join("\n"),
  };
  const dangling: Migration = { version: 2, name: "dangling", sql: "DELETE FROM parent;" };

  function seeded(): Database {
    const db = openDb(":memory:", [parent]);
    open.push(db);
    db.run("INSERT INTO parent (id, label) VALUES (1, NULL)");
    db.run("INSERT INTO child (p) VALUES (1)");
    return db;
  }

  test("a step can rebuild a referenced table, and foreign keys come back on", () => {
    const db = seeded();
    migrate(db, [parent, rebuild]);
    expect(schemaVersion(db)).toBe(2);
    expect(db.query("SELECT * FROM parent").all()).toEqual([{ id: 1, label: "" }]);
    expect(db.query("SELECT * FROM child").all()).toEqual([{ p: 1 }]);
    expect(db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
  });

  test("a step that leaves dangling references rolls back", () => {
    const db = seeded();
    expect(() => migrate(db, [parent, dangling])).toThrow(/Migration "dangling" left rows in child that point at missing rows/);
    expect(schemaVersion(db)).toBe(1);
    expect(db.query("SELECT count(*) AS n FROM parent").get()).toEqual({ n: 1 });
    expect(db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
  });

  /** A child of a missing parent from before the step, as a program with foreign keys off can write. */
  function withOlderDangling(): Database {
    const db = seeded();
    db.run("PRAGMA foreign_keys = OFF");
    db.run("INSERT INTO child (p) VALUES (2)");
    db.run("PRAGMA foreign_keys = ON");
    return db;
  }

  test("a reference that dangled before a step doesn't fail it (#72)", () => {
    const db = withOlderDangling();
    migrate(db, [parent, rebuild]);
    expect(schemaVersion(db)).toBe(2);
    expect(db.query("SELECT * FROM child").all()).toEqual([{ p: 1 }, { p: 2 }]);
  });

  test("a step that leaves a new dangling reference in a table that already had one still rolls back", () => {
    const db = withOlderDangling();
    expect(() => migrate(db, [parent, dangling])).toThrow(/Migration "dangling" left rows in child that point at missing rows/);
    expect(schemaVersion(db)).toBe(1);
  });

  test("a step that rebuilds the table of an older dangling reference doesn't fail, though the copy numbers rows anew", () => {
    const db = withOlderDangling();
    db.run("DELETE FROM child WHERE p = 1"); // a gap before it, as pruning leaves in outputs
    const rebuildChild: Migration = {
      version: 2,
      name: "rebuild_child",
      sql: [
        "CREATE TABLE child_new (p INTEGER NOT NULL REFERENCES parent (id), note TEXT) STRICT;",
        "INSERT INTO child_new (p) SELECT p FROM child;",
        "DROP TABLE child;",
        "ALTER TABLE child_new RENAME TO child;",
      ].join("\n"),
    };
    migrate(db, [parent, rebuildChild]);
    expect(schemaVersion(db)).toBe(2);
    expect(db.query("SELECT rowid, p FROM child").all()).toEqual([{ rowid: 1, p: 2 }]);
  });

  test("a new dangling reference that takes the row of an older one still rolls back", () => {
    const db = withOlderDangling();
    const swap: Migration = { version: 2, name: "swap", sql: "DELETE FROM child WHERE p = 2;\nINSERT INTO child (rowid, p) VALUES (2, 3);" };
    expect(() => migrate(db, [parent, swap])).toThrow(/Migration "swap" left rows in child that point at missing rows/);
    expect(schemaVersion(db)).toBe(1);
  });

  test("references from a WITHOUT ROWID table, which names no row, are counted", () => {
    const keyed: Migration = { ...parent, sql: "CREATE TABLE parent (id INTEGER PRIMARY KEY) STRICT;\nCREATE TABLE child (p INTEGER PRIMARY KEY REFERENCES parent (id)) STRICT, WITHOUT ROWID;" };
    const label: Migration = { version: 2, name: "label", sql: "ALTER TABLE parent ADD COLUMN label TEXT;" };
    const another: Migration = { version: 3, name: "another", sql: "INSERT INTO child (p) VALUES (3);" };
    const db = fresh([keyed]);
    db.run("PRAGMA foreign_keys = OFF");
    db.run("INSERT INTO child (p) VALUES (2)");
    db.run("PRAGMA foreign_keys = ON");
    migrate(db, [keyed, label]);
    expect(schemaVersion(db)).toBe(2);
    expect(() => migrate(db, [keyed, label, another])).toThrow(/Migration "another" left rows in child that point at missing rows/);
    expect(schemaVersion(db)).toBe(2);
  });
});
