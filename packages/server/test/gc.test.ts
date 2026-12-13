// Old versions of a cell's output go when its notebook opens, and `nb gc` (POST /api/gc) also removes unused files.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "@nb/format";
import type { ServerBroadcast } from "@nb/protocol";
import { BlobStore, blobDir } from "../src/blobs/store.ts";
import { dbPath, openDb } from "../src/db/db.ts";
import { openIndex, recordProject } from "../src/db/projects.ts";
import { createServer } from "../src/server.ts";
import { SessionRegistry } from "../src/session/registry.ts";
import { RunStore } from "../src/session/runs.ts";
import { cellHash, Session, type SessionKernel } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** The runs stored, oldest first. */
const seqs = (db: Database): unknown[] => db.query<{ seq: number }, []>("SELECT seq FROM runs ORDER BY seq").all().map(({ seq }) => seq);

describe("pruning", () => {
  let db: Database;
  let store: RunStore;
  let now: number;
  beforeEach(() => {
    db = openDb(":memory:");
    cleanups.push(() => db.close());
    store = new RunStore(db);
    now = 0;
  });

  /** Runs of these cell hashes get the numbers 1, 2, 3... */
  const run = (...hashes: string[]): void => hashes.forEach((hash) => store.start("a.nb.py", hash, ++now));
  const edit = (from: string, to: string): unknown => store.link(null, "a.nb.py", from, to, ++now);
  const prune = (keep: number, cells: string[] = [], shown: number[] = []): number => store.prune("a.nb.py", keep, cells, new Set(shown));

  test("keeps the last runs of each lineage, across the edits of its cell", () => {
    run("a", "a");
    edit("a", "b");
    run("b", "other");
    edit("b", "c");
    run("c");
    expect(prune(2)).toBe(2);
    expect(seqs(db)).toEqual([3, 4, 5]);
    expect(prune(2)).toBe(0);
  });

  test("takes the outputs of a run along, and leaves every link, as sessions still write to theirs", () => {
    run("a", "a");
    edit("a", "a");
    for (const seq of [1, 2]) store.addOutput(seq, 0, { kind: "result", data: [{ mime: "text/plain", text: `run ${seq}` }] });
    prune(1);
    expect(db.query("SELECT run FROM outputs").values()).toEqual([[2]]);
    expect(db.query("SELECT text FROM output_data").values()).toEqual([["run 2"]]);
    expect(db.query("SELECT id, old_hash, new_hash FROM lineage").values()).toEqual([[1, "a", "a"]]);
  });

  test("leaves the runs of other notebooks, even of the same code", () => {
    store.start("b.nb.py", "a", 0);
    run("a", "a");
    expect(prune(1)).toBe(1);
    expect(seqs(db)).toEqual([1, 3]);
  });

  test("two cells that started as copies of one don't use up each other's versions", () => {
    run("copied");
    edit("copied", "x");
    edit("copied", "y");
    run("x", "y", "x", "x");
    expect(prune(2)).toBe(1);
    expect(seqs(db)).toEqual([1, 3, 4, 5]);
  });

  test("ends for an edit that was undone, before and after a run", () => {
    run("a");
    edit("a", "a");
    edit("a", "b");
    run("b");
    edit("b", "a");
    run("a");
    edit("a", "b");
    run("b");
    prune(2, ["b"]);
    expect(seqs(db)).toEqual([2, 3, 4]); // 2 is one of the last runs of the cell's text
  });

  test("counts a version that has not run yet as the cell's, and keeps the runs before it", () => {
    run("a", "a", "a");
    edit("a", "typed");
    prune(2);
    expect(seqs(db)).toEqual([2, 3]);
  });

  test("keeps the versions of a cell when another one is edited to the same text", () => {
    run("a", "a", "b", "b", "b");
    edit("b", "a");
    prune(2, ["a", "a"]);
    expect(seqs(db)).toEqual([1, 2, 4, 5]);
  });

  test("keeps the versions of a cell when its copy is edited and changed back, even if that is then deleted", () => {
    run("a", "a");
    edit("a", "b");
    run("b", "b", "b");
    edit("b", "a");
    prune(2, ["a", "a"]);
    expect(seqs(db)).toEqual([1, 2, 4, 5]);
    prune(2, ["a"]);
    expect(seqs(db)).toEqual([1, 2, 4, 5]);
  });

  test("keeps the versions from before a cell had the text that another one is edited to", () => {
    run("z", "z", "z");
    edit("z", "a"); // and it doesn't run again
    run("b", "b");
    edit("b", "a");
    prune(2, ["a", "a"]);
    expect(seqs(db)).toEqual([2, 3, 4, 5]);
    edit("a", "c"); // either cell
    prune(2, ["a", "c"]);
    expect(seqs(db)).toEqual([2, 3, 4, 5]);
  });

  test("doesn't start over each time a copy of a cell is edited and changed back", () => {
    for (let i = 0; i < 5; i++) {
      run("a");
      edit("a", "b");
      run("b", "a"); // the other cell still has that text
      edit("b", "a");
    }
    prune(2, ["a", "a"]);
    expect(seqs(db)).toEqual([11, 13, 14, 15]); // the last two of each text
  });

  test("spares the runs it is told that clients show", () => {
    run("a", "a", "a", "a");
    prune(1, [], [2]);
    expect(seqs(db)).toEqual([2, 4]);
  });

  test("keeps the versions of a cell and of its edited copy, whichever runs more", () => {
    run("copied", "copied");
    edit("copied", "x");
    run("x", "x", "x");
    expect(prune(2, ["x", "copied"])).toBe(1);
    expect(seqs(db)).toEqual([1, 2, 4, 5]);

    run("copied", "copied", "copied");
    prune(2, ["copied", "x"]);
    expect(seqs(db)).toEqual([4, 5, 7, 8]);

    prune(2, ["x"]); // the first cell is deleted
    edit("copied", "y"); // or edited too
    prune(2, ["x", "y"]);
    expect(seqs(db)).toEqual([4, 5, 7, 8]);

    run("y", "y");
    edit("y", "copied"); // or changed back
    prune(2, ["x", "copied"]);
    expect(seqs(db)).toEqual([4, 5, 7, 8, 9, 10]);
  });

  test("finds all that a cell was edited from, however often it was changed back", () => {
    run("a");
    let last = "a";
    for (const next of ["b", "c", "a", "d", "e", "b", "f"]) {
      edit(last, next);
      run(next);
      last = next;
    }
    prune(2, ["f"]);
    expect(seqs(db)).toEqual([7, 8]);
  });

  // Only the prune is timed. The 40,000 rows before it can pass bun's 5 s default on a busy machine.
  test("stays fast with years of edits", () => {
    db.transaction(() => {
      for (let i = 0; i < 20_000; i++) {
        run(`v${i}`);
        edit(`v${i}`, `v${i + 1}`);
      }
    })();
    const start = performance.now();
    expect(prune(20)).toBe(20_000 - 20);
    expect(performance.now() - start).toBeLessThan(2000);
  }, 20_000);

  test("stays fast with years of deleted cells", () => {
    db.transaction(() => {
      for (let i = 0; i < 20_000; i++) {
        edit(`from ${i}`, `to ${i}`);
        run(`to ${i}`);
      }
    })();
    const start = performance.now();
    expect(prune(20)).toBe(0);
    expect(performance.now() - start).toBeLessThan(2000);
  }, 20_000);
});

describe("a session", () => {
  const NOTEBOOK = "# %%\nx = 1\n\n# %%\nx = 1\n";

  function setup(db: Database, keepVersions?: number, text = NOTEBOOK, now = Date.now): { session: Session; client: FakeClient; run: (cellId: string, times: number) => void } {
    let say: Parameters<SessionKernel["onMessage"]>[0] = () => {};
    const kernel: SessionKernel = {
      ready: true,
      send: (request) => {
        if (request.type === "execute") say({ type: "done", exec_id: request.exec_id, status: "ok", reads: [] });
      },
      onMessage: (listener) => {
        say = listener;
        return () => {};
      },
      onExit: () => () => {},
      interrupt: () => {},
      restart: async () => undefined,
      stop: async () => {},
      shutdown: async () => {},
    };
    const session = new Session({ project: tmpdir(), path: "a.nb.py", text, kernel, db, keepVersions, now });
    const client = new FakeClient();
    session.join(client);
    cleanups.push(() => db.close());
    const run = (cellId: string, times: number): void => {
      for (let i = 0; i < times; i++) session.apply(client, { type: "run", cellIds: [cellId] });
    };
    return { session, client, run };
  }

  test("prunes its notebook whenever a client joins, but not what the cells show", () => {
    const db = openDb(":memory:");
    const { session, run } = setup(db, 2);
    run("c1", 1);
    run("c2", 4); // the same code, so one lineage
    const late = new FakeClient();
    session.join(late);
    expect(seqs(db)).toEqual([1, 4, 5]);
    expect(late.got.flatMap((m) => (m.type === "runStarted" ? [[m.cellId, m.seq]] : []))).toEqual([["c1", 1], ["c2", 5]]);
  });

  test("keeps the versions of a cell that wasn't edited after it was copied, once the notebook is opened again", () => {
    const db = openDb(":memory:");
    const { session, client, run } = setup(db, 3);
    run("c1", 4);
    run("c2", 1);
    session.apply(client, { type: "edit", cellId: "c2", source: "x = 2\n", version: 0 });
    run("c2", 4);
    setup(db, 3, session.text());
    expect(seqs(db)).toEqual([3, 4, 5, 7, 8, 9]);
  });

  test.each([0, 1])("prunes the runs of a cell that the file or a client changes %i ms before each", (delay) => {
    const db = openDb(":memory:");
    let time = 0;
    const { session, client, run } = setup(db, 2, "# %%\nx = 0\n", () => (time += delay));
    for (let i = 1; i <= 4; i++) {
      time += 1;
      session.reload(`# %%\nx = ${i}\n`); // re-runs it
    }
    session.join(new FakeClient());
    expect(seqs(db)).toEqual([3, 4]);
    for (let i = 5; i <= 8; i++) {
      time += 1;
      session.apply(client, { type: "edit", cellId: "c1", source: `x = ${i}\n`, version: 4 });
      run("c1", 1);
    }
    session.join(new FakeClient());
    expect(seqs(db)).toEqual([7, 8]);
  });

  test("keeps every run if it isn't told how many to keep", () => {
    const db = openDb(":memory:");
    const { session, run } = setup(db);
    run("c1", 30);
    session.join(new FakeClient());
    expect(seqs(db)).toHaveLength(30);
  });

  test("is joined at once while another program has locked the database, and prunes at the next join", () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-gc-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDb(join(dir, "nb.db"));
    const { session, run } = setup(db, 1);
    run("c1", 3);
    const other = new Database(join(dir, "nb.db"));
    cleanups.push(() => other.close());
    const log = spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => log.mockRestore());

    other.run("BEGIN IMMEDIATE");
    const start = performance.now();
    const client = new FakeClient();
    session.join(client);
    expect(performance.now() - start).toBeLessThan(2500); // a wait takes 5 s
    expect(client.types()).toContain("joined");
    expect(log.mock.calls).toEqual([[expect.stringContaining("a.nb.py: old runs were not removed: database is locked")]]);
    other.run("ROLLBACK");
    session.join(new FakeClient());
    expect(seqs(db)).toEqual([3]);
  });

  test("deletes nothing once its database is lost", () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-gc-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "nb.db");
    const db = openDb(path);
    new RunStore(db).start("a.nb.py", "h", 0);
    const { session } = setup(db, 1);
    for (let i = 0; i < 2; i++) new RunStore(db).start("a.nb.py", "h", 0);
    rmSync(`${path}-shm`);
    const write = spyOn(db, "run");
    session.join(new FakeClient()); // no cell has outputs to show
    expect(write).not.toHaveBeenCalled();
  });
});

describe("POST /api/gc", () => {
  const HOUR_AGO = new Date(Date.now() - 3_600_000);
  const USED = "a".repeat(64);
  const UNUSED = "b".repeat(64);

  let root: string;
  let project: string;
  let index: Database;
  let sessions: SessionRegistry;
  let server: ReturnType<typeof createServer>;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "nb-gc-")));
    project = join(root, "project");
    mkdirSync(blobDir(project), { recursive: true });
    index = openIndex(":memory:");
    sessions = new SessionRegistry(index);
    server = createServer({ port: 0, token: "secret", sessions });
  });

  afterEach(async () => {
    await server.stop(true);
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** A file in the blob folder that was last written an hour ago. */
  function oldFile(name: string): void {
    writeFileSync(join(blobDir(project), name), name);
    utimesSync(join(blobDir(project), name), HOUR_AGO, HOUR_AGO);
  }

  const files = (): string[] => readdirSync(blobDir(project)).sort();

  /** Run `act` on the project's database. */
  function withDb<T>(act: (db: Database) => T): T {
    const db = openDb(dbPath(project));
    try {
      return act(db);
    } finally {
      db.close();
    }
  }

  async function gc(dir = project, init: RequestInit = {}): Promise<{ status: number; text: string }> {
    const url = new URL(`/api/gc?${new URLSearchParams({ project: dir })}`, server.url);
    const res = await fetch(url, { method: "POST", headers: { authorization: "Bearer secret" }, ...init });
    return { status: res.status, text: await res.text() };
  }

  const removed = (what: string): { status: number; text: string } => ({ status: 200, text: `Removed ${what} from ${join(project, ".nb")}.` });

  const failed = (why: string): { status: number; text: string } => ({
    status: 500,
    text: `${join(project, ".nb")} could not be cleaned up (${why}). Fix this, then run "nb gc" again.`,
  });

  test("removes old runs, the blobs only they used and what a crashed writer left", async () => {
    writeFileSync(join(project, "pyproject.toml"), "[tool.nb]\nkeep-versions = 1\n");
    withDb((db) => {
      const store = new RunStore(db);
      for (const notebook of ["a.nb.py", "deleted.nb.py"]) {
        for (const blob of [UNUSED, USED]) {
          store.addOutput(store.start(notebook, "h", 0), 0, { kind: "result", data: [{ mime: "image/png", blob }] });
        }
      }
    });
    for (const name of [USED, UNUSED, ".tmp-abc", "notes.txt"]) oldFile(name);
    expect(await gc()).toEqual(removed("2 old runs and 2 unused files"));
    expect(withDb(seqs)).toEqual([2, 4]);
    expect(files()).toEqual([USED, "notes.txt"]);
    expect(await gc()).toEqual(removed("0 old runs and 0 unused files"));
  });

  test("keeps the last 20 runs of a lineage without a setting, in a project without blobs too", async () => {
    rmSync(blobDir(project), { recursive: true });
    withDb((db) => {
      for (let i = 0; i < 21; i++) new RunStore(db).start("a.nb.py", "h", 0);
    });
    expect(await gc()).toEqual(removed("1 old run and 0 unused files"));
    expect(withDb(seqs)).toEqual(Array.from({ length: 20 }, (_, i) => i + 2));
  });

  test("keeps the versions of each cell of a notebook that isn't open, until its file is gone", async () => {
    writeFileSync(join(project, "pyproject.toml"), "[tool.nb]\nkeep-versions = 1\n");
    const path = join(project, "a.nb.py");
    const notebook = "# %%\nx = 1\n\n# %%\nx = 2\n";
    const [original = "", copy = ""] = parse(notebook).cells.map((cell) => cellHash(cell));
    withDb((db) => {
      const store = new RunStore(db);
      for (const hash of [original, original]) store.start("a.nb.py", hash, 0);
      store.link(null, "a.nb.py", original, copy, 1);
      store.start("a.nb.py", copy, 2);
    });
    writeFileSync(path, notebook);
    expect(await gc()).toEqual(removed("1 old run and 0 unused files"));
    expect(withDb(seqs)).toEqual([2, 3]);

    writeFileSync(path, new Uint8Array([0xff]));
    expect(await gc()).toEqual(failed(`${path}: the file is not UTF-8 text`));
    rmSync(path);
    expect(await gc()).toEqual(removed("1 old run and 0 unused files"));
    expect(withDb(seqs)).toEqual([3]);
  });

  test("says what to do while another program has locked the database", async () => {
    withDb((db) => {
      for (let i = 0; i < 21; i++) new RunStore(db).start("a.nb.py", "h", 0);
    });
    const other = new Database(dbPath(project));
    cleanups.push(() => other.close());
    other.run("BEGIN IMMEDIATE");
    expect(await gc()).toEqual(failed("database is locked"));
    other.run("ROLLBACK");
    expect(await gc()).toEqual(removed("1 old run and 0 unused files"));
  }, 20_000); // SQLite waits 5 s for the lock

  test("says what to do when a file can't be removed", async () => {
    withDb(() => {});
    oldFile(UNUSED);
    chmodSync(blobDir(project), 0o500);
    const answer = await gc().finally(() => chmodSync(blobDir(project), 0o755));
    expect(answer).toEqual(failed(`EACCES: permission denied, rm '${join(blobDir(project), UNUSED)}'`));
  });

  test("spares a blob that a kernel shows again while it removes others", () => {
    for (const name of [USED, UNUSED]) oldFile(name);
    const asked: string[] = [];
    const used = new Set<string>();
    used.has = (name) => {
      asked.push(name);
      return false;
    };
    const time = Date.now();
    const now = spyOn(Date, "now").mockImplementation(() => {
      // While the second file is checked, the kernel shows the first one again, as `BlobStore.put` does.
      if (now.mock.calls.length === 2) {
        const path = join(blobDir(project), asked[0] ?? "");
        if (existsSync(path)) utimesSync(path, new Date(time), new Date(time));
        else writeFileSync(path, "");
      }
      return time;
    });
    cleanups.push(() => now.mockRestore());
    new BlobStore(blobDir(project)).collect(used);
    expect(now).toHaveBeenCalledTimes(2);
    expect(files()).toEqual([asked[0] ?? ""]);
  });

  test("leaves a file that a kernel may still be writing, or whose output the server has yet to record", async () => {
    withDb(() => {});
    for (const name of [UNUSED, ".tmp-abc"]) writeFileSync(join(blobDir(project), name), name);
    expect(await gc()).toEqual(removed("0 old runs and 0 unused files"));
    expect(files()).toEqual([".tmp-abc", UNUSED]);
  });

  test("leaves what open notebooks show", async () => {
    mkdirSync(join(project, ".venv", "bin"), { recursive: true });
    writeFileSync(join(project, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
    writeFileSync(join(project, "pyproject.toml"), "[tool.nb]\nkeep-versions = 1\n");
    const show = 'n += 1\nclass Png:\n    def _repr_png_(self): return b"png %d" % n\nPng()\n';
    writeFileSync(join(project, "a.nb.py"), `# %%\nn = 0\n\n# %%\n${show}\n# %%\n${show}`);
    const session = await sessions.open(project, "a.nb.py");
    const client = new FakeClient();
    session.join(client);
    const done = client.next((m) => m.type === "runFinished" && m.seq === 4);
    session.apply(client, { type: "run", cellIds: ["c1", "c2", "c3", "c3"] });
    await done;
    const pngs = client.got.flatMap((m) => (m.type === "output" && m.output.kind === "result" ? [m.output.data[0]?.blob ?? ""] : []));
    expect(pngs).toHaveLength(3);
    for (const name of files()) utimesSync(join(blobDir(project), name), HOUR_AGO, HOUR_AGO);

    expect(await gc()).toEqual(removed("1 old run and 1 unused file")); // c3's first
    const late = new FakeClient();
    session.join(late);
    const shown = (m: ServerBroadcast): unknown => (m.type === "output" && m.output.kind === "result" ? [m.cellId, m.output.data[0]?.blob] : null);
    expect(late.got.map(shown).filter((m) => m !== null)).toEqual([["c2", pngs[0]], ["c3", pngs[2]]]);
    expect(files()).toEqual([pngs[0] ?? "", pngs[2] ?? ""].sort());

    // The next client to join prunes by the same setting.
    const again = client.next((m) => m.type === "runFinished" && m.seq === 5);
    session.apply(client, { type: "run", cellIds: ["c3"] });
    await again;
    expect(withDb(seqs)).toEqual([1, 2, 4, 5]);
    session.join(new FakeClient());
    expect(withDb(seqs)).toEqual([1, 2, 5]);

    // Its cells count even if its file is gone.
    rmSync(join(project, "a.nb.py"));
    const [first = ""] = session.cellHashes();
    withDb((db) => {
      const store = new RunStore(db);
      store.start("a.nb.py", first, 0);
      store.link(null, "a.nb.py", first, "edited copy", 1);
      store.start("a.nb.py", "edited copy", 2);
    });
    expect(await gc()).toEqual(removed("0 old runs and 1 unused file")); // the output of run 4
    expect(withDb(seqs)).toEqual([1, 2, 5, 6, 7]);

    // A lost database no longer says which blobs are in use.
    rmSync(`${dbPath(project)}-wal`);
    oldFile(UNUSED);
    expect(await gc()).toEqual({ status: 500, text: expect.stringMatching(/^Nothing was removed, because .*nb\.db-wal was deleted.*Run "nb server stop"/) });
    expect(files()).toContain(UNUSED);
  }, 20_000);

  test("creates no database, and leaves the blobs of a project that lost it", async () => {
    oldFile(UNUSED);
    expect(await gc()).toEqual(removed("0 old runs and 0 unused files"));
    expect(existsSync(dbPath(project))).toBe(false);
    expect(files()).toEqual([UNUSED]);
  });

  test("forgets the projects whose folder is gone, and only those", async () => {
    const unreadable = join(root, "locked", "project");
    recordProject(index, unreadable, 0);
    recordProject(index, project, 1);
    recordProject(index, join(root, "gone"), 2);
    recordProject(index, join(root, "file", "in-a-file"), 3);
    writeFileSync(join(root, "file"), "");
    mkdirSync(unreadable, { recursive: true });
    chmodSync(join(root, "locked"), 0o000);
    const { status, text } = await gc().finally(() => chmodSync(join(root, "locked"), 0o755));
    expect(status).toBe(200);
    expect(text.split("\n").slice(1)).toEqual([
      `${join(root, "file", "in-a-file")} is gone, so "nb ls" no longer lists it.`,
      `${join(root, "gone")} is gone, so "nb ls" no longer lists it.`,
    ]);
    expect(sessions.projects()).toEqual([project, unreadable]);
  });

  test("removes nothing with a setting that makes no sense, without a project, or for another page", async () => {
    withDb(() => {});
    oldFile(UNUSED);
    writeFileSync(join(project, "pyproject.toml"), "[tool.nb]\nkeep-versions = 0\n");
    expect(await gc()).toEqual({ status: 500, text: expect.stringContaining("keep-versions in ") });
    rmSync(join(project, "pyproject.toml"));
    expect((await gc("project")).status).toBe(400);
    expect(await gc(join(root, "gone"))).toEqual({ status: 500, text: expect.stringContaining("could not be opened") });
    expect((await gc(project, { method: "GET" })).status).toBe(404);
    expect((await gc(project, { headers: {} })).status).toBe(401);
    expect((await gc(project, { headers: { cookie: "nb_token=secret", origin: "http://127.0.0.1:1" } })).status).toBe(403);
    expect(files()).toEqual([UNUSED]);
  });
});
