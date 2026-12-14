import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION, type ServerBroadcast } from "@nb/protocol";
import { dbPath, openDb } from "../src/db/db.ts";
import { createServer } from "../src/server.ts";
import { SessionRegistry } from "../src/session/registry.ts";
import { RunStore } from "../src/session/runs.ts";
import type { Session } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
const NOTEBOOK = "# %%\nx = 1\n\n# %%\nprint(x)\n";

let root: string;
let project: string;
let sessions: SessionRegistry;
let server: ReturnType<typeof createServer>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-registry-")));
  project = join(root, "project");
  makeProject(project);
  writeFileSync(join(project, "demo.nb.py"), NOTEBOOK);
  sessions = new SessionRegistry();
  server = createServer({ port: 0, token: "secret", sessions });
});

afterEach(async () => {
  await server.stop(true);
  await sessions.close();
  rmSync(root, { recursive: true, force: true });
});

/** A project whose .venv is the test Python, so nothing has to be created. */
function makeProject(dir: string): void {
  mkdirSync(join(dir, ".venv", "bin"), { recursive: true });
  writeFileSync(join(dir, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
}

/** A client on a real WebSocket. */
class WsClient extends FakeClient {
  readonly ws: WebSocket;
  readonly opened: Promise<void>;
  readonly closed: Promise<CloseEvent>;

  constructor(path: string, projectDir = project, query: Record<string, string> = {}) {
    super();
    const url = new URL(`/ws?${new URLSearchParams({ project: projectDir, path, ...query })}`, server.url);
    this.ws = new WebSocket(url.href.replace(/^http/, "ws"), { headers: { authorization: "Bearer secret" } } as unknown as string[]);
    this.ws.onmessage = (event) => this.send(JSON.parse(String(event.data)) as ServerBroadcast);
    this.opened = new Promise((resolve) => (this.ws.onopen = () => resolve()));
    this.closed = new Promise((resolve) => (this.ws.onclose = resolve));
  }

  op(op: unknown): void {
    this.ws.send(JSON.stringify(op));
  }

  /** The first message that matches, already received or not. */
  async see(match: (m: ServerBroadcast) => boolean): Promise<ServerBroadcast> {
    return this.got.find(match) ?? this.next(match);
  }
}

const snapshot = (m: ServerBroadcast): boolean => m.type === "snapshot";
const kernel = (m: ServerBroadcast): boolean => m.type === "kernel";
const finished = (m: ServerBroadcast): boolean => m.type === "runFinished";

test("an edit made through a link is in the file once the registry is closed, and the link stays (#85)", async () => {
  symlinkSync("demo.nb.py", join(project, "link.nb.py"));
  const client = new WsClient("link.nb.py");
  await client.see(snapshot);
  client.op({ type: "edit", cellId: "c1", source: "x = 2\n", version: 0 });
  await client.see((m) => m.type === "cellEdited");
  await sessions.close();
  expect(readFileSync(join(project, "demo.nb.py"), "utf8")).toBe(NOTEBOOK.replace("x = 1", "x = 2"));
  expect(readlinkSync(join(project, "link.nb.py"))).toBe("demo.nb.py");
});

test("the notebook's saved text is kept in an .nb that only its owner can open", async () => {
  chmodSync(project, 0o755);
  const umask = process.umask(0o022); // a stricter one would hide the problem
  try {
    const client = new WsClient("demo.nb.py");
    await client.see(snapshot);
    client.op({ type: "edit", cellId: "c1", source: "x = 2\n", version: 0 });
    await client.see((m) => m.type === "cellEdited");
  } finally {
    process.umask(umask);
  }
  await sessions.close();
  expect((statSync(join(project, ".nb")).mode & 0o777).toString(8)).toBe("700");
  const db = openDb(dbPath(project));
  expect(db.query("SELECT path, content FROM file_history ORDER BY id").all()).toEqual([
    { path: "demo.nb.py", content: NOTEBOOK },
    { path: "demo.nb.py", content: NOTEBOOK.replace("x = 1", "x = 2") },
  ]);
  db.close();
});

test("a file that isn't a notebook or isn't UTF-8 is refused, and a plain .py file opens", async () => {
  writeFileSync(join(project, "data.csv"), "a,b\n1,2\n");
  symlinkSync("data.csv", join(project, "data.nb.py"));
  writeFileSync(join(project, "latin1.nb.py"), Buffer.from("s = 'caf\xe9'\n", "latin1"));
  const cases: [path: string, message: string][] = [
    ["data.csv", "is not a notebook"],
    ["data.nb.py", "is not a notebook"],
    ["latin1.nb.py", "not UTF-8 text"],
  ];
  for (const [path, message] of cases) {
    const client = new WsClient(path);
    await client.closed;
    expect(client.got).toEqual([{ type: "openFailed", message: expect.stringContaining(message) }]);
  }
  writeFileSync(join(project, "plain.py"), "x = 1\n");
  expect(await new WsClient("plain.py").see(snapshot)).toMatchObject({ cells: [{ source: "x = 1\n" }] });
});

test("opening a notebook twice over WS reuses the session, and its live run goes on (#79)", async () => {
  writeFileSync(join(project, "demo.nb.py"), "# %%\nimport time\nprint('go')\nwhile True: time.sleep(0.01)\n");
  symlinkSync("demo.nb.py", join(project, "link.nb.py"));
  const a = new WsClient("demo.nb.py");
  await a.see(snapshot);
  a.op({ type: "run", cellIds: ["c1"] });
  await a.see((m) => m.type === "output");

  const b = new WsClient("./link.nb.py"); // the same file under another name
  expect(await b.see((m) => m.type === "runStarted")).toEqual({
    type: "runStarted",
    cellId: "c1",
    seq: 1,
    source: "import time\nprint('go')\nwhile True: time.sleep(0.01)\n",
  });
  expect(b.got[0]).toEqual(a.got[0] as ServerBroadcast);
  const db = openDb(dbPath(project));
  expect(db.query("SELECT seq, notebook, status FROM runs").all()).toEqual([{ seq: 1, notebook: "demo.nb.py", status: "running" }]);
  db.close();

  b.op({ type: "interrupt" });
  expect(await a.see(finished)).toMatchObject({ seq: 1, status: "interrupted" });
  expect(await b.see(finished)).toMatchObject({ seq: 1, status: "interrupted" });
});

test("two clients that open a notebook at the same moment share one session", async () => {
  const [a, b] = [new WsClient("demo.nb.py"), new WsClient("demo.nb.py")];
  await Promise.all([a.see(snapshot), b.see(snapshot)]);
  a.op({ type: "edit", cellId: "c1", source: "x = 2\n", version: 0 });
  expect(await b.see((m) => m.type === "cellEdited")).toEqual({ type: "cellEdited", cellId: "c1", source: "x = 2\n" });
});

test("operations sent while the notebook is still opening are applied in order", async () => {
  const client = new WsClient("demo.nb.py");
  await client.opened;
  client.op({ type: "edit", cellId: "c1", source: "x = 7\n", version: 0 });
  client.op({ type: "run", cellIds: ["c1", "c2"] });
  expect(await client.see((m) => m.type === "output")).toMatchObject({ output: { text: "7\n" } });
  expect(client.got[0]?.type).toBe("snapshot");
});

test("the session and its kernel outlive the client", async () => {
  const first = new WsClient("demo.nb.py");
  await first.see(snapshot);
  first.op({ type: "run", cellIds: ["c1"] });
  await first.see(finished);
  first.ws.close();
  await first.closed;

  const second = new WsClient("demo.nb.py");
  await second.see(snapshot);
  second.op({ type: "run", cellIds: ["c2"] });
  expect(await second.see((m) => m.type === "output")).toMatchObject({ output: { text: "1\n" } });
});

test("a client that joins after a run with more output than Bun buffers by default gets all of it", async () => {
  writeFileSync(join(project, "demo.nb.py"), "# %%\nfor i in range(300): print(str(i) + 'x' * 100_000)\n");
  const ofRun = (m: ServerBroadcast): boolean => m.type === "runStarted" || m.type === "output" || m.type === "runFinished";
  const first = new WsClient("demo.nb.py");
  await first.see(snapshot);
  first.op({ type: "run", cellIds: ["c1"] });
  await first.see(finished);
  const run = first.got.filter(ofRun);
  const source = "for i in range(300): print(str(i) + 'x' * 100_000)\n";
  expect(run[0]).toEqual({ type: "runStarted", cellId: "c1", seq: 1, source, yours: true });
  run[0] = { type: "runStarted", cellId: "c1", seq: 1, source }; // a replayed run is nobody's
  expect(JSON.stringify(run).length).toBeGreaterThan(16 * 1024 * 1024);

  const second = new WsClient("demo.nb.py");
  await second.see(finished);
  // Not toEqual on the messages: a failure would print all 30 MB.
  const replay = second.got.filter(ofRun);
  expect(replay.length).toBe(run.length);
  expect(Bun.deepEquals(replay, run)).toBe(true);
}, 20_000);

test("a change another program makes to the file reaches the clients (#97)", async () => {
  const client = new WsClient("demo.nb.py");
  await client.see(kernel);
  client.clear();
  writeFileSync(join(project, "demo.nb.py"), NOTEBOOK.replace("x = 1", "x = 5"));
  expect(await client.see(snapshot)).toMatchObject({ cells: [{ id: "c1", source: "x = 5\n" }, { id: "c2" }] });
});

test("the snapshot says what the environment is", async () => {
  expect(await new WsClient("demo.nb.py").see(snapshot)).not.toHaveProperty("env");

  const other = join(root, "other");
  makeProject(other);
  writeFileSync(join(other, ".venv", "pyvenv.cfg"), "uv = 0.13.10\nversion_info = 3.12.16\n");
  writeFileSync(join(other, "demo.nb.py"), NOTEBOOK);
  const client = new WsClient("demo.nb.py", other);
  const env = { tool: "uv", python: "3.12" };
  expect(await client.see(snapshot)).toMatchObject({ version: 0, env });
  writeFileSync(join(other, "demo.nb.py"), NOTEBOOK.replace("x = 1", "x = 5"));
  expect(await client.see((m) => m.type === "snapshot" && m.version === 1)).toMatchObject({ env });
});

test("a client that joins just after an outside save starts from the saved text", async () => {
  await new WsClient("demo.nb.py").see(snapshot);
  writeFileSync(join(project, "demo.nb.py"), NOTEBOOK.replace("x = 1", "x = 5"));
  const client = new WsClient("demo.nb.py"); // sooner than the watcher reports the save
  await client.see(snapshot);
  expect(client.got[0]).toMatchObject({ cells: [{ id: "c1", source: "x = 5\n" }, { id: "c2" }] });
});

test("a notebook that can't be opened says why and closes, and opens once the cause is fixed", async () => {
  const outside = join(root, "outside.nb.py");
  writeFileSync(outside, NOTEBOOK);
  symlinkSync(outside, join(project, "out.nb.py"));
  const cases: [client: WsClient, message: string][] = [
    [new WsClient("new.nb.py"), "Check that the file exists"],
    [new WsClient("../outside.nb.py"), "is not inside the project"],
    [new WsClient("out.nb.py"), "is not inside the project"],
    [new WsClient("demo.nb.py", "project"), "absolute path"],
    [new WsClient(""), "absolute path"],
  ];
  for (const [client, message] of cases) {
    await client.closed;
    expect(client.got).toEqual([{ type: "openFailed", message: expect.stringContaining(message) }]);
  }
  writeFileSync(join(project, "new.nb.py"), NOTEBOOK);
  expect(await new WsClient("new.nb.py").see(snapshot)).toMatchObject({ path: "new.nb.py" });
});

test("a client that only reads starts no session, and joins the one that is open", async () => {
  const reads = new WsClient("demo.nb.py", project, { readonly: "1" });
  await reads.closed;
  expect(reads.got).toEqual([
    {
      type: "snapshot",
      protocol: PROTOCOL_VERSION,
      path: "demo.nb.py",
      cells: [
        { id: "c1", kind: "code", source: "x = 1\n", attrs: [] },
        { id: "c2", kind: "code", source: "print(x)\n", attrs: [] },
      ],
      version: 0,
    },
    { type: "kernel", state: "stopped" },
    { type: "joined" },
  ]);
  expect(existsSync(dbPath(project))).toBe(false); // a session would have made it
  expect(sessions.projects()).toEqual([]);

  const client = new WsClient("demo.nb.py");
  await client.see(snapshot);
  client.op({ type: "run", cellIds: ["c1"] });
  await client.see(finished);
  const joins = new WsClient("demo.nb.py", project, { readonly: "1" });
  expect(await joins.see(finished)).toMatchObject({ cellId: "c1", status: "ok" });

  const missing = new WsClient("new.nb.py", project, { readonly: "1" });
  await missing.closed;
  expect(missing.got).toEqual([{ type: "openFailed", message: expect.stringContaining("Check that the file exists") }]);
});

test("a failed start is retried by the next open", async () => {
  const bin = join(project, ".venv", "bin");
  rmSync(bin, { recursive: true });
  const broken = new WsClient("demo.nb.py");
  await broken.closed;
  expect(broken.got).toEqual([{ type: "openFailed", message: expect.stringContaining("has no working Python") }]);
  makeProject(project);
  expect(await new WsClient("demo.nb.py").see(snapshot)).toMatchObject({ path: "demo.nb.py" });
});

test("the project's idle timeout stops the kernel, and a bad one is reported when the notebook opens", async () => {
  const pyproject = join(project, "pyproject.toml");
  writeFileSync(pyproject, "[tool.nb]\nidle-timeout-minutes = 0\n");
  const refused = new WsClient("demo.nb.py");
  await refused.closed;
  expect(refused.got).toEqual([{ type: "openFailed", message: expect.stringContaining(`idle-timeout-minutes in ${pyproject}`) }]);

  writeFileSync(pyproject, "[tool.nb]\nidle-timeout-minutes = 0.005\n");
  const client = new WsClient("demo.nb.py");
  expect(await client.see((m) => m.type === "kernel" && m.state === "stopped")).toMatchObject({
    message: expect.stringContaining("in-memory state was lost"),
  });
  client.op({ type: "run", cellIds: ["c1", "c2"] });
  expect(await client.see((m) => m.type === "output")).toMatchObject({ output: { text: "1\n" } });
});

test("a notebook open in one project is refused in another that also contains it", async () => {
  const inner = join(project, "inner");
  makeProject(inner);
  writeFileSync(join(inner, "a.nb.py"), NOTEBOOK);
  await new WsClient("inner/a.nb.py").see(snapshot);
  const other = new WsClient("a.nb.py", inner);
  await other.closed;
  // The whole message, as the notebook's own path also contains both folders.
  const cause = `${join(inner, "a.nb.py")} is already open in the project ${project}. Open it from there.`;
  const advice = `To open it in the project ${inner} instead, run "nb server stop" first. This stops all kernels, so their variables are lost.`;
  expect(other.got).toEqual([{ type: "openFailed", message: `${cause} ${advice}` }]);
});

describe.each([
  ["nb.db is a file", false],
  ["nb.db is a link", true],
])("opening a second notebook of a project whose %s", (_what, linked) => {
  let nb: string;
  let path: string;
  /** Where the database is: `path`, or the file it links to. SQLite keeps the WAL next to it. */
  let file: string;
  let refused: string;

  beforeEach(async () => {
    nb = join(project, ".nb");
    path = dbPath(project);
    file = path;
    if (linked) {
      file = join(root, "data", "real.db");
      mkdirSync(join(root, "data"));
      mkdirSync(nb);
      symlinkSync("../../data/real.db", path);
    }
    const shown = linked ? file : ".nb/nb.db";
    refused =
      'The notebook was not opened, because .nb/nb.db was deleted or replaced while demo.nb.py was open. Run "nb server stop", then open the notebook again. This stops all kernels, so their variables are lost. ' +
      `If another nb.db was put in its place, delete ${shown}-wal and ${shown}-shm after the stop and before you open any notebook of the project, unless they came with the new file. Old ones would overwrite its data.`;
    writeFileSync(join(project, "b.nb.py"), NOTEBOOK);
    // Each kernel adds its pid to a file.
    writeFileSync(join(project, ".venv", "bin", "python"), `#!/bin/sh\necho $$ >> '${join(root, "pids")}'\nexec '${python}' "$@"\n`);
    const client = new WsClient("demo.nb.py");
    await client.see(snapshot);
    client.op({ type: "run", cellIds: ["c1", "c2", "c1"] });
    await client.see((m) => m.type === "runFinished" && m.seq === 3);
  });

  /** A database with one run, whose cell hash is "restored". */
  function saveRun(to: string): Database {
    const db = openDb(to);
    new RunStore(db).start("demo.nb.py", "restored", 0);
    return db;
  }

  function moveBackupOverDb(): void {
    const backup = join(root, "backup.db");
    saveRun(backup).close();
    renameSync(backup, file);
  }

  function recorded(): unknown[] {
    const db = openDb(path);
    const runs = db.query("SELECT seq, notebook, cell_hash FROM runs ORDER BY seq").all();
    db.close();
    return runs;
  }

  const kernelPids = (): number[] => readFileSync(join(root, "pids"), "utf8").trim().split("\n").map(Number);

  function isAlive(pid: number): boolean {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  }

  const RESTORED = { seq: 1, notebook: "demo.nb.py", cell_hash: "restored" };

  test("nothing changed: it opens, and both record their runs in the one nb.db", async () => {
    const client = new WsClient("b.nb.py");
    expect(await client.see(() => true)).toMatchObject({ type: "snapshot", path: "b.nb.py" });
    client.op({ type: "run", cellIds: ["c1"] });
    expect(await client.see(finished)).toEqual({ type: "runFinished", cellId: "c1", seq: 4, status: "ok", reads: [] });
    const notebooks = ["demo.nb.py", "demo.nb.py", "demo.nb.py", "b.nb.py"];
    expect(recorded()).toEqual(notebooks.map((notebook, i) => ({ seq: i + 1, notebook, cell_hash: expect.any(String) })));
  });

  test("a backup moved over nb.db: it is refused, and the advice keeps the restored run", async () => {
    moveBackupOverDb();
    const restored = readFileSync(file);
    expect(await new WsClient("b.nb.py").see(() => true)).toEqual({ type: "openFailed", message: refused });
    while (kernelPids().length < 2) await Bun.sleep(5); // a kernel left running may not have written its pid yet
    expect(kernelPids().map(isAlive)).toEqual([true, false]);
    const leftover = [`${file}-wal`, `${file}-shm`];
    expect(leftover.map((old) => existsSync(old))).toEqual([true, true]);
    expect(readFileSync(file).equals(restored)).toBe(true);

    await sessions.close();
    for (const old of leftover) rmSync(old);
    expect(recorded()).toEqual([RESTORED]);
  });

  test("a backup moved over nb.db: it is also refused if the server stops while it opens", async () => {
    moveBackupOverDb();
    const restored = readFileSync(file);
    const opening = sessions.open(project, "b.nb.py").then(() => "opened", (err: Error) => err.message);
    await sessions.close();
    expect(await opening).toBe(refused);
    expect(readFileSync(file).equals(restored)).toBe(true);
  });

  test("a database with its own WAL moved in next to the old nb.db-shm: it is refused, and the advice keeps the restored runs", async () => {
    const backup = join(root, "backup.db");
    const db = saveRun(backup);
    for (let seq = 2; seq <= 4; seq++) new RunStore(db).start("demo.nb.py", "restored", 0);
    for (const end of ["", "-wal"]) copyFileSync(`${backup}${end}`, `${backup}.copy${end}`); // before `close` empties the WAL
    db.close();
    for (const end of ["", "-wal"]) renameSync(`${backup}.copy${end}`, `${file}${end}`);
    const restored = [file, `${file}-wal`].map((path) => readFileSync(path));
    expect(restored[1]?.length).toBeGreaterThan(0);

    expect(await new WsClient("b.nb.py").see(() => true)).toEqual({ type: "openFailed", message: refused });
    expect([file, `${file}-wal`].map((path, i) => restored[i]?.equals(readFileSync(path)))).toEqual([true, true]);
    expect(existsSync(`${file}-shm`)).toBe(true);

    await sessions.close();
    rmSync(`${file}-shm`);
    expect(recorded()).toEqual([1, 2, 3, 4].map((seq) => ({ ...RESTORED, seq })));
  });

  test("a backup moved over nb.db and only the old nb.db-wal deleted: it is refused, and the advice keeps the restored run", async () => {
    moveBackupOverDb();
    rmSync(`${file}-wal`);
    expect(await new WsClient("b.nb.py").see(() => true)).toEqual({ type: "openFailed", message: refused });
    await sessions.close();
    rmSync(`${file}-shm`);
    expect(recorded()).toEqual([RESTORED]);
  });

  test("only nb.db deleted: it is refused, and no new one is made", async () => {
    rmSync(file);
    expect(await new WsClient("b.nb.py").see(() => true)).toEqual({ type: "openFailed", message: refused });
    expect(existsSync(file)).toBe(false);
  });

  test("the whole .nb deleted: it opens, and its run is recorded in a new one", async () => {
    rmSync(nb, { recursive: true });
    const client = new WsClient("b.nb.py");
    await client.see(snapshot);
    client.op({ type: "run", cellIds: ["c1"] });
    expect(await client.see(finished)).toEqual({ type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [] });
    expect(recorded()).toEqual([{ seq: 1, notebook: "b.nb.py", cell_hash: expect.any(String) }]);
  });

  test(".nb replaced by one with its own nb.db-wal: it opens, and the runs in that WAL are kept", async () => {
    const other = join(root, "other");
    const db = saveRun(dbPath(other));
    rmSync(nb, { recursive: true });
    mkdirSync(nb);
    for (const end of ["", "-wal"]) copyFileSync(`${dbPath(other)}${end}`, `${path}${end}`); // before `close` empties the WAL
    db.close();
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
    const client = new WsClient("b.nb.py");
    await client.see(snapshot);
    client.op({ type: "run", cellIds: ["c1"] });
    expect(await client.see(finished)).toEqual({ type: "runFinished", cellId: "c1", seq: 2, status: "ok", reads: [] });
    expect(recorded()).toEqual([RESTORED, { seq: 2, notebook: "b.nb.py", cell_hash: expect.any(String) }]);
  });

  test("only nb.db deleted: a notebook of another project opens", async () => {
    rmSync(file);
    const other = join(root, "other");
    makeProject(other);
    writeFileSync(join(other, "b.nb.py"), NOTEBOOK);
    expect(await new WsClient("b.nb.py", other).see(() => true)).toMatchObject({ type: "snapshot", path: "b.nb.py" });
  });

  describe.each(["-wal", "-shm"])("only nb.db%s lost", (end) => {
    let lost: string;

    beforeEach(() => {
      const shown = linked ? file : ".nb/nb.db";
      lost =
        `The notebook was not opened, because ${shown}${end} was deleted or replaced while demo.nb.py was open. ` +
        'Run "nb server stop", then open the notebook again. This stops all kernels, so their variables are lost. Recent runs may be missing from the database.';
    });

    test("deleted: it is refused, and the file is not made again", async () => {
      const db = readFileSync(file);
      rmSync(`${file}${end}`);
      expect(await new WsClient("b.nb.py").see(() => true)).toEqual({ type: "openFailed", message: lost });
      expect(existsSync(`${file}${end}`)).toBe(false);
      expect(readFileSync(file).equals(db)).toBe(true);
      while (kernelPids().length < 2) await Bun.sleep(5);
      expect(kernelPids().map(isAlive)).toEqual([true, false]);
    });

    test("replaced: it is refused, and the new file is left as it is", async () => {
      const copy = join(root, "copy");
      copyFileSync(`${file}${end}`, copy);
      const replacement = readFileSync(copy);
      renameSync(copy, `${file}${end}`);
      expect(await new WsClient("b.nb.py").see(() => true)).toEqual({ type: "openFailed", message: lost });
      expect(readFileSync(`${file}${end}`).equals(replacement)).toBe(true);
    });

    test("deleted: a notebook of another project opens", async () => {
      rmSync(`${file}${end}`);
      const other = join(root, "other");
      makeProject(other);
      writeFileSync(join(other, "b.nb.py"), NOTEBOOK);
      expect(await new WsClient("b.nb.py", other).see(() => true)).toMatchObject({ type: "snapshot", path: "b.nb.py" });
    });
  });

  test("the only open notebook closed normally: one that still starts is not refused for a lost file", async () => {
    await sessions.close();
    for (const end of ["-wal", "-shm"]) rmSync(`${file}${end}`, { force: true }); // SQLite on macOS keeps them
    const session = await sessions.open(project, "b.nb.py");
    expect(session.path).toBe("b.nb.py");
  });
});

test("a kernel that can't start is reported, though it fails while the notebook opens", async () => {
  chmodSync(join(project, ".venv", "bin", "python"), 0o644);
  const client = new WsClient("demo.nb.py");
  expect(await client.see((m) => m.type === "kernel" && m.state === "dead")).toMatchObject({
    message: expect.stringContaining("could not start"),
  });
});

test("a message that isn't an operation closes that connection and changes nothing", async () => {
  const other = new WsClient("demo.nb.py");
  await other.see((m) => m.type === "joined");
  other.clear();
  const bad = [
    "{",
    "null",
    "[]",
    '{"type":"bogus"}',
    '{"type":"edit","cellId":"c1"}',
    '{"type":"edit","cellId":"c1","source":""}',
    '{"type":"insert","after":null,"kind":"raw","source":""}',
    '{"type":"move","cellId":"c1"}',
    '{"type":"delete"}',
    '{"type":"run","cellIds":"c1"}',
    '{"type":"run","cellIds":[1]}',
    '{"type":"install"}',
    '{"type":"install","package":["numpy"]}',
    '{"type":"install","package":"setuptools","restart":"yes"}',
    '{"type":"scratch"}',
    '{"type":"scratch","source":1}',
    '{"type":"promote"}',
    '{"type":"pin","path":"a.svg","size":null}',
    '{"type":"pin","cellId":"c1","size":null}',
    '{"type":"pin","cellId":"c1","path":1,"size":null}',
    '{"type":"pin","cellId":"c1","path":"a.svg"}',
    '{"type":"pin","cellId":"c1","path":"a.svg","size":800}',
    '{"type":"history"}',
    '{"type":"history","cellId":1}',
    '{"type":"restore"}',
    '{"type":"restore","id":"1"}',
    '{"type":"restore","id":1.5}',
    '{"type":"complete","reqId":1,"code":"x"}',
    '{"type":"complete","reqId":"1","code":"x","cursor":1}',
    '{"type":"complete","reqId":1.5,"code":"x","cursor":1}',
    '{"type":"inspect","reqId":1,"code":1,"cursor":0}',
    '{"type":"inspect","reqId":1,"code":"x","cursor":0.5}',
  ];
  for (const message of bad) {
    const client = new WsClient("demo.nb.py");
    await client.see(kernel);
    client.ws.send(message);
    const { code, reason } = await client.closed;
    expect({ message, code, reason }).toEqual({ message, code: 1008, reason: expect.stringContaining("reconnect") });
  }
  expect(other.got).toEqual([]);
});

/** Run a cell that never ends. Resolves to the process id of the client's kernel. */
async function keepBusy(client: WsClient): Promise<number> {
  await client.see(snapshot);
  client.op({ type: "run", cellIds: ["c1"] });
  const out = await client.see((m) => m.type === "output");
  return out.type === "output" && out.output.kind === "stream" ? Number(out.output.text) : NaN;
}

const ENDLESS = "# %%\nimport os\nprint(os.getpid())\nwhile True: pass\n";

test("closing the registry stops the kernels, even those busy with a cell", async () => {
  writeFileSync(join(project, "demo.nb.py"), ENDLESS);
  const pids = [
    await keepBusy(new WsClient("demo.nb.py")),
    await keepBusy(new WsClient("demo.nb.py", project, { fresh: "1" })),
  ];
  expect(new Set(pids).size).toBe(2);
  for (const pid of pids) expect(process.kill(pid, 0)).toBe(true);
  await sessions.close();
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
});

test("closing the registry waits for the kernel of a fresh session whose client has just left", async () => {
  writeFileSync(join(project, "demo.nb.py"), ENDLESS);
  const client = new WsClient("demo.nb.py", project, { fresh: "1" });
  const pid = await keepBusy(client);
  expect(process.kill(pid, 0)).toBe(true);
  client.ws.close();
  await client.closed;
  await Bun.sleep(50); // the server has seen it too
  await sessions.close();
  expect(() => process.kill(pid, 0)).toThrow();
});

test("a fresh session has its own kernel and leaves the live one, the file and the database alone", async () => {
  const live = new WsClient("demo.nb.py");
  await live.see(snapshot);
  live.op({ type: "run", cellIds: ["c1"] });
  await live.see(finished);
  live.clear();

  const fresh = new WsClient("demo.nb.py", project, { fresh: "1" });
  await fresh.see((m) => m.type === "joined");
  expect(fresh.types()).toEqual(["snapshot", "kernel", "joined"]); // no run of the live session
  fresh.op({ type: "run", cellIds: ["c2"] });
  expect(await fresh.see((m) => m.type === "output")).toMatchObject({ output: { ename: "NameError" } });
  fresh.op({ type: "edit", cellId: "c1", source: "x = 2\n", version: 0 });
  await fresh.see((m) => m.type === "cellEdited");
  fresh.ws.close();
  await sessions.close(); // saves what isn't saved yet

  expect(live.got.filter((m) => m.type !== "kernel")).toEqual([]); // its own run ends with an `idle`
  expect(readFileSync(join(project, "demo.nb.py"), "utf8")).toBe(NOTEBOOK);
  const db = openDb(dbPath(project));
  expect(db.query("SELECT seq, status FROM runs").all()).toEqual([{ seq: 1, status: "ok" }]);
  db.close();
});

test("a fresh session writes no pinned files", async () => {
  const source = "class S:\n    def _repr_svg_(self): return '<svg/>'\nS()\n";
  writeFileSync(join(project, "demo.nb.py"), `# %% pin=figures/a.svg\n${source}\n# %% pin=a.txt\n1\n`);
  const runAll = async (session: Session): Promise<ServerBroadcast[]> => {
    const client = new FakeClient();
    session.join(client);
    const last = client.next((m) => finished(m) && m.type === "runFinished" && m.cellId === "c2");
    session.apply(client, { type: "run", cellIds: ["c1", "c2"] });
    await last;
    return client.got.filter(finished);
  };
  const fresh = await sessions.openFresh(project, "demo.nb.py");
  for (const run of await runAll(fresh.session)) expect(run).not.toHaveProperty("pinError"); // it was not to write any
  await fresh.close();
  expect(existsSync(join(project, "figures"))).toBe(false);

  await runAll(await sessions.open(project, "demo.nb.py"));
  expect(readFileSync(join(project, "figures/a.svg"), "utf8")).toBe("<svg/>");
});

test("a pin goes stale when another notebook writes its file, and still is after a restart", async () => {
  // Copies of one notebook, so their cells have the same hash.
  for (const path of ["a.nb.py", "b.nb.py"]) {
    writeFileSync(join(project, path), "# %% pin=a.svg\nclass S:\n    def _repr_svg_(self): return '<svg/>'\nS()\n");
  }
  const open = async (path: string) => {
    const session = await sessions.open(project, path);
    const client = new FakeClient();
    session.join(client);
    const run = async (): Promise<void> => {
      const ended = client.next(finished);
      session.apply(client, { type: "run", cellIds: ["c1"] });
      await ended;
    };
    return { run, state: () => client.got.findLast((m) => m.type === "pins")?.cells[0]?.state };
  };
  const [a, b] = [await open("a.nb.py"), await open("b.nb.py")];
  await a.run();
  expect([a.state(), b.state()]).toEqual(["synced", "stale"]);
  await b.run();
  expect([a.state(), b.state()]).toEqual(["stale", "synced"]);

  await sessions.close();
  sessions = new SessionRegistry();
  const [a2, b2] = [await open("a.nb.py"), await open("b.nb.py")];
  expect([a2.state(), b2.state()]).toEqual(["stale", "synced"]);
});

test("a notebook opened after a server restart shows each cell's last output, marked order", async () => {
  const session = await sessions.open(project, "demo.nb.py");
  const client = new FakeClient();
  session.join(client);
  const last = client.next((m) => m.type === "runFinished" && m.cellId === "c2");
  session.apply(client, { type: "run", cellIds: ["c1", "c2"] });
  await last;

  await sessions.close();
  sessions = new SessionRegistry();
  const reopened = new FakeClient();
  (await sessions.open(project, "demo.nb.py")).join(reopened);
  const got = reopened.got.slice(0, reopened.types().indexOf("joined"));
  for (const cellId of ["c1", "c2"]) {
    expect(got).toContainEqual(expect.objectContaining({ type: "runStarted", cellId }));
    expect(got).toContainEqual(expect.objectContaining({ type: "runFinished", cellId, status: "ok" }));
  }
  expect(got).toContainEqual(expect.objectContaining({ type: "output", cellId: "c2", output: { kind: "stream", name: "stdout", text: "1\n" } }));
  expect(got).toContainEqual({ type: "freshness", cells: [{ cellId: "c1", state: "order" }, { cellId: "c2", state: "order" }] });
  expect(got.map(({ type }) => type)).not.toContain("vars");
});

test("a fresh session sends outputs but doesn't keep them, as that would be in the server's memory", async () => {
  writeFileSync(join(project, "demo.nb.py"), "# %%\nprint('x')\n1\n");
  const { session, close } = await sessions.openFresh(project, "demo.nb.py");
  const client = new FakeClient();
  session.join(client);
  session.apply(client, { type: "run", cellIds: ["c1"] });
  await client.next(finished);
  expect(client.types().filter((type) => type === "output")).toHaveLength(2);

  const later = new FakeClient(); // it would be sent what was kept
  session.join(later);
  expect(later.types()).toContain("runFinished");
  expect(later.types()).not.toContain("output");
  await close();
});
