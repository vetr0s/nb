// The index of known projects: the registry adds a project when a notebook in it opens,
// and GET /api/projects lists them for `nb ls`.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openIndex } from "../src/db/projects.ts";
import { createServer } from "../src/server.ts";
import { SessionRegistry } from "../src/session/registry.ts";

const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");

let root: string;
let index: string;
let sessions: SessionRegistry;
let server: ReturnType<typeof createServer>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-projects-")));
  index = join(root, "state", "index.db");
  sessions = new SessionRegistry(openIndex(index));
  server = createServer({ port: 0, token: "secret", sessions });
});

afterEach(async () => {
  await server.stop(true);
  await sessions.close();
  rmSync(root, { recursive: true, force: true });
});

/** A project with the notebook a.nb.py, whose .venv is the test Python. */
function makeProject(name: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, ".venv", "bin"), { recursive: true });
  writeFileSync(join(dir, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(dir, "a.nb.py"), "# %%\nx = 1\n");
  return dir;
}

async function listed(): Promise<unknown> {
  const res = await fetch(new URL("/api/projects", server.url), { headers: { authorization: "Bearer secret" } });
  expect(res.status).toBe(200);
  return res.json();
}

test("a project is listed by its real path once a notebook in it opens, the one opened last first", async () => {
  const [a, b] = [makeProject("a"), makeProject("b")];
  symlinkSync(a, join(root, "link"));
  expect(await listed()).toEqual([]);
  await sessions.open(join(root, "link"), "a.nb.py");
  await sessions.open(b, "a.nb.py");
  expect(await listed()).toEqual([b, a]);
  await sessions.open(a, "./a.nb.py"); // joins the open session
  expect(await listed()).toEqual([a, b]);
});

test("the list stays in index.db for the next server", async () => {
  const a = makeProject("a");
  await sessions.open(a, "a.nb.py");
  await sessions.close();
  const next = new SessionRegistry(openIndex(index));
  expect(next.projects()).toEqual([a]);
});

test("a notebook that can't be opened adds no project", async () => {
  const a = makeProject("a");
  makeProject("b");
  writeFileSync(join(a, "data.csv"), "a\n");
  writeFileSync(join(a, "bad.py"), new Uint8Array([0xff, 0xfe]));
  for (const path of ["missing.nb.py", "data.csv", "../b/a.nb.py", "bad.py"]) await expect(sessions.open(a, path)).rejects.toThrow();
  expect(await listed()).toEqual([]);
});

test("a notebook refused as open in another project adds no project", async () => {
  const outer = makeProject("outer");
  const inner = join(outer, "inner");
  mkdirSync(inner);
  writeFileSync(join(inner, "n.nb.py"), "# %%\nx = 1\n");
  await sessions.open(outer, "inner/n.nb.py");
  await expect(sessions.open(inner, "n.nb.py")).rejects.toThrow(`already open in the project ${outer}`);
  expect(await listed()).toEqual([outer]);
});

test("a notebook still opens when its project can't be written to index.db, and the server log says why", async () => {
  const db = new Database(index);
  db.run("CREATE TRIGGER full BEFORE INSERT ON projects BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  db.close();
  const a = makeProject("a");
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect((await sessions.open(a, "a.nb.py")).path).toBe("a.nb.py");
    expect(errors.mock.calls).toEqual([[expect.stringContaining(`${a} was not added to ${index} (disk is full).`)]]);
  } finally {
    errors.mockRestore();
  }
  expect(await listed()).toEqual([]);
});
