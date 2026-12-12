// Every schema change, in order. Each migration lives in its own file named
// `NNNN_<what>.ts` and exports `migration`; add it to this list too (a test
// checks that the files and the list agree). Never edit a migration that has
// shipped: add a new one instead (CLAUDE.md, core rule 9).
//
// Migrations run with foreign keys off, so a step can rebuild a table the
// way SQLite documents (create new, copy, drop old, rename). Each step ends
// with `PRAGMA foreign_key_check`; a violation that wasn't there before rolls the step back.
import type { Migration } from "../db.ts";
import { migration as schemaV1 } from "./0001_schema_v1.ts";
import { migration as runSource } from "./0002_run_source.ts";

export const MIGRATIONS: readonly Migration[] = [schemaV1, runSource];
