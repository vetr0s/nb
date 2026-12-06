// Every schema change, in order. Each migration lives in its own file named
// `NNNN_<what>.ts` and exports `migration`; add it to this list too (a test
// checks that the files and the list agree). Never edit a migration that has
// shipped: add a new one instead (CLAUDE.md, core rule 9).
import type { Migration } from "../db.ts";

export const MIGRATIONS: readonly Migration[] = [];
