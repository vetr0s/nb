import { afterEach, expect, test } from "bun:test";
import { constants, Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dbPath, enableWal, followLinks, migrate, openDb, rememberFile, schemaVersion, type Migration } from "../src/db/db.ts";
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

test("a disk where SQLite can't use WAL mode is refused with what to do, as SQLite only keeps the old mode", () => {
  // unix-dotfile has no shared memory, like the locking SQLite uses on macOS for SMB and AFP shares.
  const dir = project();
  const db = track(new Database(`file:${join(dir, "nb.db")}?vfs=unix-dotfile`, constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_URI));
  expect(() => enableWal(db)).toThrow(
    `nb can't use the database in file:${dir}, as this disk doesn't support SQLite's WAL mode. Network shares often don't. Move the project to a local disk.`,
  );
});

test.each([
  ["a missing .nb is created for its owner only", undefined, "700"],
  ["an .nb its owner opened to others keeps its mode", 0o755, "755"],
])("%s", (_, existing, expected) => {
  const dir = project();
  chmodSync(dir, 0o755);
  const nb = join(dir, ".nb");
  const umask = process.umask(0o022); // a stricter one would hide the problem
  try {
    if (existing !== undefined) mkdirSync(nb, { mode: existing });
    const db = track(openDb(dbPath(dir)));
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
  } finally {
    process.umask(umask);
  }
  expect((statSync(nb).mode & 0o777).toString(8)).toBe(expected);
});

test("a WAL that was not there when it was remembered counts as gone, even if one is made later", () => {
  const wal = join(project(), "nb.db-wal"); // a disk without shared memory has no WAL mode
  const gone = rememberFile(() => wal);
  expect(gone()).toBe(true);
  writeFileSync(wal, "");
  expect(gone()).toBe(true);
});

test("followLinks finds the file that SQLite opens, before and after it exists", () => {
  const dir = realpathSync(project());
  for (const folder of ["project", "far/nb", "far/data"]) mkdirSync(join(dir, folder), { recursive: true });
  symlinkSync("../far/nb", join(dir, "project", ".nb"));
  symlinkSync("../data/hop.db", join(dir, "far", "nb", "nb.db")); // not project/data, though .nb is in project
  symlinkSync(join(dir, "far", "data", "real.db"), join(dir, "far", "data", "hop.db"));
  const path = dbPath(join(dir, "project"));
  const real = join(dir, "far", "data", "real.db");
  expect(followLinks(path)).toBe(real);
  const db = track(openDb(path));
  expect(db.query<{ file: string }, []>("PRAGMA database_list").get()?.file).toBe(real);
  expect(existsSync(`${real}-wal`)).toBe(true);
  expect(followLinks(path)).toBe(real);
  expect(followLinks(real)).toBe(real);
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

test("processes opening one new database at once all succeed", async () => {
  // Each process opens the same fresh file and runs five migrations. Without
  // the busy timeout first, or the version re-check inside the write lock,
  // some of them fail with "database is locked" or "table already exists".
  const path = dbPath(project());
  const worker = join(import.meta.dir, "fixtures/open-db.ts");
  for (let round = 0; round < 10; round++) {
    rmSync(join(path, ".."), { recursive: true, force: true });
    const procs = Array.from({ length: 6 }, () =>
      Bun.spawn([process.execPath, worker, path], { stdout: "ignore", stderr: "pipe" }),
    );
    const results = await Promise.all(procs.map(async (p) => [await p.exited, await new Response(p.stderr).text()] as const));
    expect(results).toEqual(Array.from({ length: 6 }, () => [0, ""] as const));
    const db = new Database(path);
    expect(schemaVersion(db)).toBe(5);
    db.close();
  }
}, 30_000);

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

test("a database from a newer nb is refused with a message that names its file, as there are two kinds", () => {
  const path = dbPath(project());
  openDb(path, [one, two]).close();
  expect(() => openDb(path, [one])).toThrow(`The database ${path} is at schema version 2, but this nb only knows up to 1. Update nb to open it.`);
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
