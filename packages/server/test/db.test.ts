import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dbPath, migrate, openDb, schemaVersion, type Migration } from "../src/db/db.ts";
import { MIGRATIONS } from "../src/db/migrations/index.ts";

const dirs: string[] = [];
const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "nb-db-"));
  dirs.push(dir);
  return dir;
}

function track(db: Database): Database {
  open.push(db);
  return db;
}

const one: Migration = { version: 1, name: "notes", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);" };
const two: Migration = {
  version: 2,
  name: "tags",
  sql: "CREATE TABLE tags (note INTEGER NOT NULL REFERENCES notes(id), tag TEXT NOT NULL);\nCREATE INDEX tags_note ON tags(note);",
};

function tables(db: Database): string[] {
  return db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name);
}

test("opens .nb/nb.db in WAL mode with every real migration applied", () => {
  const path = dbPath(project());
  expect(path.endsWith(join(".nb", "nb.db"))).toBe(true);
  const db = track(openDb(path));
  expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
  expect(db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
  expect(schemaVersion(db)).toBe(MIGRATIONS.length);
});

test("real migrations apply to a fresh database and reapplying is a no-op", () => {
  const path = dbPath(project());
  openDb(path).close();
  const db = track(openDb(path));
  expect(schemaVersion(db)).toBe(MIGRATIONS.length);
});

test("applies all migrations to a fresh database and records the version", () => {
  const db = track(openDb(":memory:", [one, two]));
  expect(schemaVersion(db)).toBe(2);
  expect(tables(db)).toEqual(["notes", "tags"]);
});

test("running again is idempotent and keeps data", () => {
  const path = dbPath(project());
  const first = openDb(path, [one, two]);
  first.run("INSERT INTO notes (body) VALUES (?)", ["kept"]);
  first.close();
  const db = track(openDb(path, [one, two]));
  migrate(db, [one, two]);
  expect(schemaVersion(db)).toBe(2);
  expect(db.query<{ body: string }, []>("SELECT body FROM notes").all()).toEqual([{ body: "kept" }]);
});

test("two handles on one file migrate without conflict", () => {
  const path = dbPath(project());
  const a = track(openDb(path, []));
  const b = track(new Database(path));
  // `a` opened at version 0, then `b` migrated; `a` must not re-run the steps.
  migrate(b, [one, two]);
  b.run("INSERT INTO notes (body) VALUES (?)", ["from b"]);
  expect(() => migrate(a, [one, two])).not.toThrow();
  expect(schemaVersion(a)).toBe(2);
  expect(a.query<{ body: string }, []>("SELECT body FROM notes").all()).toEqual([{ body: "from b" }]);
});

test("an older database gets only the newer migrations", () => {
  const path = dbPath(project());
  openDb(path, [one]).close();
  const db = track(openDb(path, [one, two]));
  expect(schemaVersion(db)).toBe(2);
  expect(tables(db)).toEqual(["notes", "tags"]);
});

test("a failing migration rolls back and leaves the previous version", () => {
  const broken: Migration = { version: 2, name: "broken", sql: "CREATE TABLE half (x);\nCREATE TABLE notes (y);" };
  const db = track(new Database(":memory:"));
  expect(() => migrate(db, [one, broken])).toThrow();
  expect(schemaVersion(db)).toBe(1);
  expect(tables(db)).toEqual(["notes"]);
});

test("a database from a newer nb is refused with a clear message", () => {
  const db = track(new Database(":memory:"));
  migrate(db, [one, two]);
  expect(() => migrate(db, [one])).toThrow(/schema version 2, but this nb only knows up to 1\. Update nb/);
});

test("migrations must be numbered 1, 2, 3... in order", () => {
  const db = track(new Database(":memory:"));
  expect(() => migrate(db, [two])).toThrow(/Number migrations 1, 2, 3/);
  expect(() => migrate(db, [one, one])).toThrow(/Number migrations 1, 2, 3/);
  expect(schemaVersion(db)).toBe(0);
});

test("the migrations folder and the MIGRATIONS list agree", () => {
  const dir = join(import.meta.dir, "../src/db/migrations");
  const files = readdirSync(dir)
    .filter((f) => f !== "index.ts")
    .sort();
  for (const f of files) expect(f).toMatch(/^\d{4}_[a-z0-9_]+\.ts$/);
  expect(files.map((f) => Number(f.slice(0, 4)))).toEqual(MIGRATIONS.map((m) => m.version));
  expect(files.map((f) => f.slice(5, -3))).toEqual(MIGRATIONS.map((m) => m.name));
});
