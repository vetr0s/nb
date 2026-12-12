// The project database, `.nb/nb.db`: runs, outputs, lineage, file history and
// pins. WAL mode so readers never block the writer. The schema only changes
// through numbered migrations; the applied version is SQLite's `user_version`.
import { Database } from "bun:sqlite";
import { mkdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isMissing } from "../blobs/store.ts";
import { MIGRATIONS } from "./migrations/index.ts";

/** One schema step. `version` is its number (1, 2, 3...); `sql` may hold several statements. */
export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

const BUSY_TIMEOUT = "PRAGMA busy_timeout = 5000";

/** Path of a project's database. */
export function dbPath(projectDir: string): string {
  return join(projectDir, ".nb", "nb.db");
}

/**
 * Open (creating if needed) a database and bring it up to date. Use ":memory:"
 * for one that isn't kept. Throws if the file was written by a newer nb.
 */
export function openDb(path: string, migrations: readonly Migration[] = MIGRATIONS): Database {
  // Outputs of a private notebook are stored here. A folder that exists keeps its mode.
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path, { create: true, strict: true });
  try {
    // The busy timeout comes first: switching a new file to WAL takes a lock,
    // and a second process opening it at the same moment must wait, not fail.
    db.exec(BUSY_TIMEOUT);
    enableWal(db);
    migrate(db, migrations);
    db.exec("PRAGMA foreign_keys = ON");
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/**
 * The file that SQLite opens for `path`: where its links lead, even if nothing is there. SQLite keeps
 * the WAL next to that file, not next to a link. Throws if nb can't look there.
 */
export function followLinks(path: string): string {
  try {
    const target = readlinkSync(path);
    const next = isAbsolute(target) ? target : `${dirname(path)}/${target}`;
    return followLinks(inRealFolder(next));
  } catch (err) {
    if (isMissing(err) || (err as NodeJS.ErrnoException).code === "EINVAL") return path; // not a link, or one into a missing folder
    throw err;
  }
}

/** The path of a file with the links and ".." in its folder resolved, if nb may do that. */
function inRealFolder(file: string): string {
  try {
    // `join` and the plain realpathSync drop a folder before "..", even if it is a link to another place.
    return join(realpathSync.native(dirname(file)), basename(file));
  } catch (err) {
    if (isMissing(err)) throw err;
    return file; // on macOS this needs a folder that nb can list, but SQLite doesn't
  }
}

/**
 * Remember a file that SQLite has just opened. The function returned tells whether it isn't at `locate()` now:
 * deleted, replaced or never there. SQLite may not notice, as it can go on writing to a deleted file.
 */
export function rememberFile(locate: () => string): () => boolean {
  if (locate() === ":memory:") return () => false;
  const opened = fileId(locate());
  return () => {
    try {
      const now = fileId(locate());
      return now === undefined || now !== opened;
    } catch {
      return false; // a folder nb can't look into doesn't stop the open connection
    }
  };
}

/** Which file is at a path, by device and inode. Undefined if there is none. */
function fileId(path: string): string | undefined {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

/** Do `write`, which fails at once if another program has locked the database. */
export function withoutWaiting(db: Database, write: () => void): void {
  db.exec("PRAGMA busy_timeout = 0");
  try {
    write();
  } finally {
    db.exec(BUSY_TIMEOUT);
  }
}

/**
 * Switch to WAL. Converting a new file needs an exclusive lock, and when two
 * processes race for it SQLite can report SQLITE_BUSY at once without calling
 * the busy handler (it would deadlock otherwise), so retry here for up to 5s.
 * Where WAL can't work, SQLite keeps the old mode without an error, so it is read back.
 */
export function enableWal(db: Database): void {
  const deadline = Date.now() + 5000;
  let mode: string | undefined;
  for (;;) {
    try {
      mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get()?.journal_mode;
      break;
    } catch (err) {
      if (!isBusy(err) || Date.now() > deadline) throw err;
      Bun.sleepSync(5 + Math.random() * 20);
    }
  }
  if (mode === "wal" || mode === "memory") return; // a database in memory has no WAL
  throw new Error(
    `nb can't use the database in ${dirname(db.filename)}, as this disk doesn't support SQLite's WAL mode. Network shares often don't. Move the project to a local disk.`,
  );
}

function isBusy(err: unknown): boolean {
  return err instanceof Error && /SQLITE_BUSY|database is locked/.test(`${(err as { code?: string }).code ?? ""} ${err.message}`);
}

/** The schema version recorded in the database (0 for a fresh one). */
export function schemaVersion(db: Database): number {
  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  return row?.user_version ?? 0;
}

/**
 * Apply every migration newer than the recorded version, each in its own
 * transaction together with the version bump, so a failed step leaves the
 * database at the previous version. Running it again does nothing, and so does
 * a step another process applied after this one first read the version.
 *
 * Foreign keys are off while migrating (SQLite ignores that pragma inside a
 * transaction, so it is set around them), which lets a step rebuild a table.
 * Each step is checked with `PRAGMA foreign_key_check` before it commits, and
 * fails only for references that point at missing rows after it but not before.
 */
export function migrate(db: Database, migrations: readonly Migration[] = MIGRATIONS): void {
  checkOrder(migrations);
  const foreignKeys = db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys === 1;
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    applyMigrations(db, migrations);
  } finally {
    if (foreignKeys) db.exec("PRAGMA foreign_keys = ON");
  }
}

function applyMigrations(db: Database, migrations: readonly Migration[]): void {
  const current = schemaVersion(db);
  const latest = migrations.length;
  if (current > latest) {
    throw new Error(
      `The database ${db.filename} is at schema version ${current}, but this nb only knows up to ${latest}. Update nb to open it.`,
    );
  }
  for (const m of migrations.slice(current)) {
    // IMMEDIATE takes the write lock before reading the version, so when two
    // processes open the same database at once, the second one waits and
    // then sees the step as done instead of running it twice.
    db.transaction(() => {
      if (schemaVersion(db) >= m.version) return;
      const older = new Map<string, number>();
      for (const { key } of danglingRefs(db)) older.set(key, (older.get(key) ?? 0) + 1);
      db.exec(m.sql);
      // A reference is new once it outnumbers the same ones from before the step.
      const broken = danglingRefs(db).filter(({ key }) => {
        const left = older.get(key) ?? 0;
        older.set(key, left - 1);
        return left <= 0;
      });
      if (broken.length > 0) {
        const tables = [...new Set(broken.map((row) => row.table))].join(", ");
        throw new Error(
          `Migration "${m.name}" left rows in ${tables} that point at missing rows. Fix the migration so every reference has a target.`,
        );
      }
      // PRAGMA can't take a bound parameter; version is a checked integer.
      db.exec(`PRAGMA user_version = ${m.version}`);
    }).immediate();
  }
}

interface DanglingRef {
  readonly table: string;
  /** The table, its parent and the values found in no parent row. A rebuild keeps them but numbers rows anew. */
  readonly key: string;
}

/** The references to missing rows, one per row and foreign key. */
function danglingRefs(db: Database): DanglingRef[] {
  const rows = db.query<{ table: string; rowid: number | null; parent: string; fkid: number }, []>("PRAGMA foreign_key_check").all();
  return rows.map(({ table, rowid, parent, fkid }) => ({
    table,
    // shortcut: a renamed table's references look new, and a WITHOUT ROWID table's are only counted; fix once a step does either.
    key: JSON.stringify([table, parent, rowid === null ? null : refValues(db, table, rowid, fkid)]),
  }));
}

/** The values that foreign key `fkid` of `table` looks up, as the one row of a query for row `rowid`. */
function refValues(db: Database, table: string, rowid: number, fkid: number): unknown[][] {
  const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
  const columns = db
    .query<{ from: string }, [string, number]>('SELECT "from" FROM pragma_foreign_key_list(?) WHERE id = ? ORDER BY seq')
    .all(table, fkid)
    .map((fk) => quote(fk.from));
  return db.query<unknown[], [number]>(`SELECT ${columns.join(", ")} FROM ${quote(table)} WHERE rowid = ?`).values(rowid);
}

/** Migrations must be numbered 1, 2, 3... with no gaps or repeats. */
function checkOrder(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1 || !Number.isInteger(m.version)) {
      throw new Error(`Migration "${m.name}" has version ${m.version} but is number ${i + 1} in the list. Number migrations 1, 2, 3... in order.`);
    }
  });
}
