// Worker for db.test.ts: opens the database at argv[2] with five synthetic
// migrations, so several copies can race on one file.
import { openDb, type Migration } from "../../src/db/db.ts";

const path = process.argv[2];
if (path === undefined) throw new Error("usage: open-db.ts <path>");
const migrations: Migration[] = Array.from({ length: 5 }, (_, i) => ({
  version: i + 1,
  name: `t${i + 1}`,
  sql: `CREATE TABLE t${i + 1} (x INTEGER);`,
}));
openDb(path, migrations).close();
