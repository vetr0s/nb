// The user's index of known projects, `index.db` in the state folder. The server adds a
// project, or moves it to the top, each time a notebook in it opens; `nb ls` lists them,
// and `nb gc` removes those whose folder is gone.
import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { join } from "node:path";
import { isMissing } from "../blobs/store.ts";
import { openDb, type Migration } from "./db.ts";

// Never edit a migration that has shipped: add the next one to this list (CLAUDE.md, core rule 9).
const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "projects",
    sql: `
-- path is the real path of the project folder. opened_at is unix milliseconds.
CREATE TABLE projects (
  path      TEXT    PRIMARY KEY,
  opened_at INTEGER NOT NULL
) STRICT;
`,
  },
];

export function indexPath(stateDir: string): string {
  return join(stateDir, "index.db");
}

/** Open (creating if needed) the index. Use ":memory:" in tests. */
export function openIndex(path: string): Database {
  return openDb(path, MIGRATIONS);
}

export function recordProject(index: Database, project: string, at: number = Date.now()): void {
  index.query("INSERT INTO projects (path, opened_at) VALUES (?, ?) ON CONFLICT (path) DO UPDATE SET opened_at = excluded.opened_at").run(project, at);
}

/** The folders of the known projects, the one opened last first. */
export function knownProjects(index: Database): string[] {
  return index.query<{ path: string }, []>("SELECT path FROM projects ORDER BY opened_at DESC, path").all().map((row) => row.path);
}

/** Take the projects whose folder is gone off the list. Returns their folders. */
export function forgetDeleted(index: Database): string[] {
  const gone = knownProjects(index).filter(isGone);
  for (const path of gone) index.query("DELETE FROM projects WHERE path = ?").run(path);
  return gone;
}

/** False for a folder that nb can't look into. */
function isGone(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (err) {
    return isMissing(err);
  }
}
