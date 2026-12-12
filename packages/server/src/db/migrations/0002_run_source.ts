// The code that each run ran, so a version in a cell's output history can be restored (#70). It is null for the runs
// recorded before this migration, as nothing kept their code.
import type { Migration } from "../db.ts";

export const migration: Migration = {
  version: 2,
  name: "run_source",
  sql: "ALTER TABLE runs ADD COLUMN source TEXT;",
};
