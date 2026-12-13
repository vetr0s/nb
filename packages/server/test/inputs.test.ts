import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ServerBroadcast } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { KernelProcess } from "../src/kernel/process.ts";
import { textHash } from "../src/session/file.ts";
import { InputWatcher, isWatchable } from "../src/session/inputs.ts";
import { Session } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const python = process.env.NB_TEST_PYTHON ?? "python3";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const idle = (m: ServerBroadcast): boolean => m.type === "kernel" && m.state === "idle";

function setup(text: string): { session: Session; client: FakeClient; dir: string; kernel: KernelProcess } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "nb-inputs-"))); // real, as a session's project is
  writeFileSync(join(dir, "data.csv"), "a,b\n1,2\n");
  writeFileSync(join(dir, "other.csv"), "x\n");
  const kernel = new KernelProcess({ python, cwd: dir, env: { NB_BLOB_DIR: join(dir, "blobs") } });
  const session = new Session({ project: dir, path: "demo.nb.py", text, kernel, db: openDb(":memory:") });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => kernel.shutdown());
  cleanups.push(() => session.stopWatching());
  const client = new FakeClient();
  session.join(client);
  return { session, client, dir, kernel };
}

async function runAll(session: Session, client: FakeClient, cellIds: string[]): Promise<void> {
  const done = client.next(idle);
  session.apply(client, { type: "run", cellIds });
  await done;
  client.clear();
}

const NOTEBOOK = "# %%\nx = 0\n\n# %%\nrows = open('data.csv').read()\n\n# %%\nn = len(rows)\n";

describe("input-file staleness", () => {
  test("a changed input marks its cell and the cells below stale, and runs nothing", async () => {
    const { session, client, dir } = setup(NOTEBOOK);
    await runAll(session, client, ["c1", "c2", "c3"]);
    const marked = client.next((m) => m.type === "freshness");
    writeFileSync(join(dir, "data.csv"), "a,b\n3,4\n");
    expect(await marked).toEqual({
      type: "freshness",
      cells: [
        { cellId: "c2", state: "stale" },
        { cellId: "c3", state: "stale" },
      ],
    });
    await Bun.sleep(200);
    expect(client.types()).toEqual(["freshness"]); // no run started
  });

  test("re-running the cell reads the new file and makes it fresh again", async () => {
    const { session, client, dir } = setup(NOTEBOOK);
    await runAll(session, client, ["c1", "c2", "c3"]);
    const marked = client.next((m) => m.type === "freshness");
    writeFileSync(join(dir, "data.csv"), "changed\n");
    await marked;
    client.clear();
    const done = client.next(idle);
    session.apply(client, { type: "run", cellIds: ["c2", "c3"] });
    await done;
    const states = new Map<string, string>();
    for (const m of client.got) if (m.type === "freshness") for (const c of m.cells) states.set(c.cellId, c.state);
    expect(Object.fromEntries(states)).toEqual({ c2: "fresh", c3: "fresh" });
  });

  test("a file changed while the run that read it is still going stays stale", async () => {
    const { session, client, dir } = setup("# %%\nimport time\nrows = open('data.csv').read()\nprint('read')\ntime.sleep(0.6)\n");
    await runAll(session, client, ["c1"]); // watch data.csv
    const read = client.next((m) => m.type === "output" && m.cellId === "c1");
    const done = client.next(idle);
    session.apply(client, { type: "run", cellIds: ["c1"] });
    await read;
    writeFileSync(join(dir, "data.csv"), "changed during the run\n");
    await done;
    // Any later change recomputes freshness; the cell must still be stale.
    session.apply(client, { type: "insert", after: "c1", kind: "md", source: "note\n" });
    const states = new Map<string, string>();
    for (const m of client.got) if (m.type === "freshness") for (const c of m.cells) states.set(c.cellId, c.state);
    expect(states.get("c1")).toBe("stale");
  });

  test("a cell that reads what the cell above has just written stays fresh, though the watch notices the write late", async () => {
    const { session, client } = setup("# %%\nopen('clean.csv', 'w').write('1')\n\n# %%\nrows = open('clean.csv').read()\n\n# %%\nrows\n");
    await runAll(session, client, ["c1", "c2", "c3"]); // from now on clean.csv is watched
    await runAll(session, client, ["c1", "c2", "c3"]);
    await Bun.sleep(400);
    expect(client.got).toEqual([]);
  });

  test("a write that a run's start noticed still marks the cells that don't run", async () => {
    const { session, client } = setup("# %%\nopen('data.csv', 'w').write('1')\n\n# %%\nrows = open('data.csv').read()\n\n# %%\nx = 1\n");
    await runAll(session, client, ["c1", "c2"]);
    const done = client.next(idle);
    session.apply(client, { type: "run", cellIds: ["c1", "c3"] });
    await done;
    const states = new Map<string, string>();
    for (const m of client.got) if (m.type === "freshness") for (const c of m.cells) states.set(c.cellId, c.state);
    expect(states.get("c2")).toBe("stale");
    client.clear();
    await Bun.sleep(400);
    expect(client.got).toEqual([]);
  });

  test("a file changed during the cell's first run marks it stale, though nothing watched it yet (#103)", async () => {
    const { session, client, dir } = setup("# %%\nimport time\nrows = open('data.csv').read()\nprint('read')\ntime.sleep(0.6)\n");
    const read = client.next((m) => m.type === "output" && m.cellId === "c1");
    const done = client.next(idle);
    session.apply(client, { type: "run", cellIds: ["c1"] });
    await read;
    writeFileSync(join(dir, "data.csv"), "changed during the first run\n");
    await done;
    const states = new Map<string, string>();
    for (const m of client.got) if (m.type === "freshness") for (const c of m.cells) states.set(c.cellId, c.state);
    expect(states.get("c1")).toBe("stale");
  });

  test.each<[how: string, end: (dir: string, kernel: KernelProcess) => void]>([
    ["ends", (dir) => rmSync(join(dir, "hold"))],
    ["dies with its kernel", (_dir, kernel) => process.kill(kernel.pid ?? 0, "SIGKILL")],
  ])("a file changed during a run that %s marks its cell stale, though a whole-second mtime dates it before the run", async (_how, end) => {
    const hold = "import os, time\nrows = open('data.csv').read()\nprint('read')\nwhile os.path.exists('hold'): time.sleep(0.01)\n";
    const { session, client, dir, kernel } = setup(`# %%\n${hold}\n# %%\nsame = open('data.csv').read()\n`);
    await runAll(session, client, ["c1", "c2"]); // watch data.csv
    writeFileSync(join(dir, "hold"), "");
    const start = Math.floor(Date.now() / 1000); // the second a disk that keeps whole seconds dates a write in
    const read = client.next((m) => m.type === "output" && m.cellId === "c1");
    session.apply(client, { type: "run", cellIds: ["c1"] });
    await read;
    const seen = client.next((m) => m.type === "freshness" && m.cells.some(({ cellId, state }) => cellId === "c2" && state === "stale"));
    writeFileSync(join(dir, "data.csv"), "changed during the run\n");
    utimesSync(join(dir, "data.csv"), start, start);
    await seen; // the watch reported it while c1 ran
    const ended = client.next((m) => m.type === "kernel" && (m.state === "idle" || m.state === "dead"));
    end(dir, kernel);
    await ended;
    const states = new Map<string, string>();
    for (const m of client.got) if (m.type === "freshness") for (const c of m.cells) states.set(c.cellId, c.state);
    expect(states.get("c1")).toBe("stale");
  });

  test("a cell's own writes of the files it reads leave it and the cells below fresh, run after run, but an outside write doesn't", async () => {
    const { session, client, dir } = setup(
      "# %%\nopen('out.csv', 'w').write('x')\nback = open('out.csv').read()\n\n" +
        "# %%\nold = open('data.csv').read()\nopen('data.csv', 'w').write(old + 'a')\n\n# %%\nx = 1\n",
    );
    for (let run = 0; run < 3; run++) {
      const done = client.next(idle);
      session.apply(client, { type: "run", cellIds: ["c1", "c2", "c3"] }); // from the second, the watch sees the writes
      await done;
    }
    await Bun.sleep(400); // the watch's late reports
    expect(client.got).toContainEqual(expect.objectContaining({ type: "runFinished", cellId: "c1", reads: [expect.stringMatching(/out\.csv$/)] }));
    const stale = client.got.flatMap((m) => (m.type === "freshness" ? m.cells.filter(({ state }) => state === "stale") : []));
    expect(stale).toEqual([]);
    client.clear();
    const marked = client.next((m) => m.type === "freshness");
    writeFileSync(join(dir, "out.csv"), "changed outside");
    expect(await marked).toEqual({
      type: "freshness",
      cells: [
        { cellId: "c1", state: "stale" },
        { cellId: "c2", state: "stale" },
        { cellId: "c3", state: "stale" },
      ],
    });
  });

  test("a cell that rewrites the file it reads through a rename stays fresh, run after run", async () => {
    const { session, client } = setup("# %%\nimport os\nold = open('data.csv').read()\nopen('data.tmp', 'w').write(old + 'a')\nos.replace('data.tmp', 'data.csv')\n");
    for (let run = 0; run < 3; run++) {
      const done = client.next(idle);
      session.apply(client, { type: "run", cellIds: ["c1"] }); // from the second, the watch sees the rename
      await done;
    }
    await Bun.sleep(400); // the watch's late reports
    expect(client.got).toContainEqual(expect.objectContaining({ type: "runFinished", reads: [expect.stringMatching(/data\.csv$/)] }));
    const stale = client.got.flatMap((m) => (m.type === "freshness" ? m.cells.filter(({ state }) => state === "stale") : []));
    expect(stale).toEqual([]);
  });

  test("a cell that rewrites the file it reads with pandas' to_parquet, which skips `open`, stays fresh, run after run", async () => {
    const { session, client, dir } = setup("# %%\nimport pandas as pd\npd.read_parquet('data.parquet').to_parquet('data.parquet')\n");
    writeFileSync(join(dir, "data.parquet"), "1");
    // The project folder comes first on sys.path. This writer skips `open`, as pyarrow's native one does.
    writeFileSync(
      join(dir, "pandas.py"),
      "import os\nclass DataFrame:\n    def to_parquet(self, path):\n        fd = os.open(path, os.O_WRONLY | os.O_TRUNC)\n" +
        "        os.write(fd, b'2')\n        os.close(fd)\ndef read_parquet(path):\n    return DataFrame()\n",
    );
    for (let run = 0; run < 3; run++) {
      const done = client.next(idle);
      session.apply(client, { type: "run", cellIds: ["c1"] }); // from the second, the watch sees the write
      await done;
    }
    await Bun.sleep(400); // the watch's late reports
    expect(client.got).toContainEqual(expect.objectContaining({ type: "runFinished", status: "ok", reads: [expect.stringMatching(/data\.parquet$/)] }));
    const stale = client.got.flatMap((m) => (m.type === "freshness" ? m.cells.filter(({ state }) => state === "stale") : []));
    expect(stale).toEqual([]);
  });

  test("a quick cell's write of a file that the cell above read marks that cell stale, though it writes in the millisecond it starts", async () => {
    const { session, client } = setup("# %%\nback = open('data.csv').read()\n\n# %%\nopen('data.csv', 'a').write('y')\n");
    for (let run = 0; run < 12; run++) {
      const done = client.next(idle);
      session.apply(client, { type: "run", cellIds: ["c1", "c2"] });
      await done;
      const states = new Map<string, string>();
      for (const m of client.got) if (m.type === "freshness") for (const c of m.cells) states.set(c.cellId, c.state);
      expect(states.get("c1")).toBe("stale");
      client.clear();
    }
  });

  test("a file dated after the run's end doesn't count as changed during it", async () => {
    const { session, client, dir } = setup("# %%\nrows = open('data.csv').read()\n");
    const tomorrow = new Date(Date.now() + 86_400_000);
    utimesSync(join(dir, "data.csv"), tomorrow, tomorrow);
    const done = client.next(idle);
    session.apply(client, { type: "run", cellIds: ["c1"] });
    await done;
    expect(client.got).toContainEqual(expect.objectContaining({ type: "runFinished", reads: [expect.stringMatching(/data\.csv$/)] }));
    expect(client.got.filter((m) => m.type === "freshness")).toEqual([]);
  });

  test("a cell that goes away stops the watch on the files only it read (#104)", async () => {
    const { session, client, dir } = setup(
      "# %%\nopen('other.csv').read()\n\n# %%\nopen('data.csv').read()\n\n# %%\nopen('third.csv').read()\n\n# %%\nx = 1\n",
    );
    writeFileSync(join(dir, "third.csv"), "z\n");
    await runAll(session, client, ["c1", "c2", "c3"]);
    const watched = spyOn(InputWatcher.prototype, "set");
    cleanups.push(() => watched.mockRestore());
    session.apply(client, { type: "delete", cellId: "c3" });
    expect([...(watched.mock.lastCall?.[0] ?? [])]).toEqual([expect.stringMatching(/other\.csv$/), expect.stringMatching(/data\.csv$/)]);
    const version = "# %%\nopen('other.csv').read()\n\n# %%\nx = 1\n";
    const id = session["runs"].keepVersion(null, "demo.nb.py", 0, textHash(version), version);
    session.apply(client, { type: "restore", id }); // a file-history restore removes c2
    expect(client.got).not.toContainEqual(expect.objectContaining({ type: "rejected" }));
    expect([...(watched.mock.lastCall?.[0] ?? [])]).toEqual([expect.stringMatching(/other\.csv$/)]);
    session.reload("# %%\nx = 1\n"); // an outside edit removes c1
    expect([...(watched.mock.lastCall?.[0] ?? [])]).toEqual([]);
  });

  const IMPORTS = "# %%\nx = 0\n\n# %%\nimport helper\n\n# %%\ny = helper.answer\n";
  const OLD_CODE = "helper.py changed after the kernel imported it, so this run used the old code. Restart the kernel, then run the cell again.";

  test("an edited module that a cell imported marks it and the cells below stale, and runs nothing", async () => {
    const { session, client, dir } = setup(IMPORTS);
    writeFileSync(join(dir, "helper.py"), "answer = 1\n");
    await runAll(session, client, ["c1", "c2", "c3"]);
    const marked = client.next((m) => m.type === "freshness");
    writeFileSync(join(dir, "helper.py"), "answer = 22\n");
    expect(await marked).toEqual({
      type: "freshness",
      cells: [
        { cellId: "c2", state: "stale" },
        { cellId: "c3", state: "stale" },
      ],
    });
    await Bun.sleep(200);
    expect(client.types()).toEqual(["freshness"]); // no run started
  });

  test("a run that imports a changed module stays stale and says to restart, until a restart", async () => {
    const { session, client, dir } = setup(IMPORTS);
    writeFileSync(join(dir, "helper.py"), "answer = 1\n");
    await runAll(session, client, ["c1", "c2", "c3"]);
    const marked = client.next((m) => m.type === "freshness");
    writeFileSync(join(dir, "helper.py"), "answer = 22\n");
    await marked;
    const finished = client.next((m) => m.type === "runFinished");
    await runAll(session, client, ["c2"]);
    expect(await finished).toMatchObject({ type: "runFinished", cellId: "c2", status: "ok", oldImports: OLD_CODE });
    session.apply(client, { type: "insert", after: "c3", kind: "md", source: "note\n" }); // recomputes freshness
    expect(session["freshness"].get("c2")).toBe("stale");
    const restarted = client.next(idle);
    session.apply(client, { type: "restart" });
    await restarted;
    const again = client.next((m) => m.type === "runFinished");
    await runAll(session, client, ["c2"]);
    expect(await again).not.toHaveProperty("oldImports");
    expect(session["freshness"].get("c2") ?? "fresh").toBe("fresh"); // it keeps only the cells that aren't fresh
  });

  test("files no cell read don't mark anything", async () => {
    const { session, client, dir } = setup(NOTEBOOK);
    await runAll(session, client, ["c1", "c2", "c3"]);
    writeFileSync(join(dir, "other.csv"), "y\n");
    await Bun.sleep(300);
    expect(client.got).toEqual([]);
  });

  test("a scratch run leaves nothing behind: no watched file and no kept run", async () => {
    const { session, client } = setup(NOTEBOOK);
    await runAll(session, client, ["c2"]);
    const watched = spyOn(InputWatcher.prototype, "set");
    cleanups.push(() => watched.mockRestore());
    const done = client.next(idle);
    session.apply(client, { type: "scratch", source: "open('other.csv').read()\n" });
    await done;
    expect(client.got).toContainEqual(expect.objectContaining({ type: "runFinished", reads: [expect.stringMatching(/other\.csv$/)] }));
    expect([...(watched.mock.lastCall?.[0] ?? [])]).toEqual([expect.stringMatching(/data\.csv$/)]);
    expect([...session["readsOf"].keys()]).toEqual(["c2"]);
    expect([...session["runOf"].keys()]).toEqual(["c2"]);
  });

  test("system, cache and config folders are never watched, as CLAUDE.md logs (#61, #106)", () => {
    for (const path of ["/home/me/project/data.csv", "/opt/project/data.csv", "/var/www/app/data.csv", "/var/folders/xy/T/nb/data.csv"]) {
      expect(isWatchable(path)).toBe(true);
    }
    for (const path of [
      "/usr/share/fonts/opentype/inter/Inter-Regular.otf",
      "/etc/localtime",
      "/var/cache/fontconfig/x.cache",
      "/var/lib/dpkg/status",
      "/proc/self/status",
      "/sys/fs/cgroup/cpu.max",
      "/dev/urandom",
      "/System/Library/Fonts/Helvetica.ttc",
      "/Library/Fonts/Arial.ttf",
      join(homedir(), ".cache", "matplotlib", "fontlist.json"),
      join(homedir(), ".config", "matplotlib", "matplotlibrc"),
      join(homedir(), ".local", "share", "fonts", "x.ttf"),
      join(homedir(), ".matplotlib", "matplotlibrc"),
      join(homedir(), "Library", "Fonts", "x.ttf"),
    ]) {
      expect(isWatchable(path)).toBe(false);
    }
  });
});

/** Wait until `count` changes were reported. macOS can take over a second. */
async function reported(changes: readonly string[], count: number): Promise<void> {
  const deadline = performance.now() + 4000;
  while (changes.length < count && performance.now() < deadline) await Bun.sleep(5);
}

describe("InputWatcher", () => {
  function watcher(): { dir: string; changes: string[]; inputs: InputWatcher } {
    const dir = mkdtempSync(join(tmpdir(), "nb-watch-"));
    const changes: string[] = [];
    const inputs = new InputWatcher((path) => changes.push(path));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanups.push(() => inputs.close());
    return { dir, changes, inputs };
  }

  test("a set after close watches nothing (#104)", async () => {
    const { dir, changes, inputs } = watcher();
    const path = join(dir, "data.csv");
    writeFileSync(path, "1");
    inputs.close();
    inputs.set(new Set([path]));
    await Bun.sleep(100);
    writeFileSync(path, "2");
    await Bun.sleep(300);
    inputs.check();
    expect(changes).toEqual([]);
  });

  test("a change to the file that a link leads to is reported (#105)", async () => {
    const { dir, changes, inputs } = watcher();
    mkdirSync(join(dir, "store"));
    writeFileSync(join(dir, "store", "data.csv"), "1");
    symlinkSync(join(dir, "store", "data.csv"), join(dir, "data.csv"));
    inputs.set(new Set([join(dir, "data.csv")]));
    await Bun.sleep(100);
    writeFileSync(join(dir, "store", "data.csv"), "2");
    await reported(changes, 1);
    expect(changes).toEqual([join(dir, "data.csv")]);
  });

  test("a link that is pointed elsewhere is reported, and so is a change to where it leads now, with no run between (#105)", async () => {
    const { dir, changes, inputs } = watcher();
    mkdirSync(join(dir, "store"));
    writeFileSync(join(dir, "store", "v1.csv"), "1");
    writeFileSync(join(dir, "store", "v2.csv"), "2");
    symlinkSync(join(dir, "store", "v1.csv"), join(dir, "data.csv"));
    inputs.set(new Set([join(dir, "data.csv")]));
    await Bun.sleep(100);
    symlinkSync(join(dir, "store", "v2.csv"), join(dir, "data.tmp"));
    renameSync(join(dir, "data.tmp"), join(dir, "data.csv"));
    await reported(changes, 1);
    expect(changes).toEqual([join(dir, "data.csv")]);
    writeFileSync(join(dir, "store", "v2.csv"), "changed");
    await reported(changes, 2);
    expect(changes).toEqual([join(dir, "data.csv"), join(dir, "data.csv")]);
  });

  test("a folder that was unreadable when its watch started is watched once a run starts after it is readable", async () => {
    const { dir, changes, inputs } = watcher();
    const path = join(realpathSync(dir), "sub", "data.csv"); // else macOS can't resolve the folder until it is readable, and the new real path is armed
    mkdirSync(join(dir, "sub"));
    writeFileSync(path, "1");
    chmodSync(join(dir, "sub"), 0o000);
    inputs.set(new Set([path]));
    chmodSync(join(dir, "sub"), 0o755);
    inputs.check(); // reports the file, which it could not look at before
    await Bun.sleep(300);
    expect(changes).toEqual([path]);
    writeFileSync(path, "2");
    await reported(changes, 2);
    expect(changes).toEqual([path, path]);
  });

  // Only Linux can fail this, if Bun emits `error` there for a deleted folder and nothing catches it.
  test("a deleted folder throws nothing, and its file is reported gone once a run starts, if not before", async () => {
    const { dir, changes, inputs } = watcher();
    const path = join(dir, "sub", "data.csv");
    mkdirSync(join(dir, "sub"));
    writeFileSync(path, "1");
    inputs.set(new Set([path]));
    await Bun.sleep(100);
    rmSync(join(dir, "sub"), { recursive: true });
    await Bun.sleep(300); // what the watch emits: nothing, on macOS
    inputs.check();
    expect(changes).toEqual([path]);
  });

  test("a folder watch that fails, as Linux's may once the folder is deleted, throws nothing and is started again once a run starts", async () => {
    const { dir, changes, inputs } = watcher();
    const path = join(dir, "data.csv");
    writeFileSync(path, "1");
    inputs.set(new Set([path]));
    await Bun.sleep(100);
    const [folder] = inputs["folders"].values();
    folder?.watcher?.emit("error", new Error("the folder is gone"));
    inputs.check();
    await Bun.sleep(300);
    writeFileSync(path, "2");
    await reported(changes, 1);
    expect(changes).toEqual([path]);
  });

  test("a folder link that is pointed elsewhere is watched where it leads once a run starts (#105)", async () => {
    const { dir, changes, inputs } = watcher();
    for (const version of ["v1", "v2"]) {
      mkdirSync(join(dir, version));
      writeFileSync(join(dir, version, "data.csv"), version);
    }
    symlinkSync(join(dir, "v1"), join(dir, "cur"));
    const path = join(dir, "cur", "data.csv");
    inputs.set(new Set([path]));
    await Bun.sleep(100);
    symlinkSync(join(dir, "v2"), join(dir, "cur.tmp"));
    renameSync(join(dir, "cur.tmp"), join(dir, "cur"));
    inputs.check();
    await Bun.sleep(300);
    expect(changes).toEqual([path]);
    writeFileSync(join(dir, "v2", "data.csv"), "changed");
    await reported(changes, 2);
    expect(changes).toEqual([path, path]);
  });

  // Only Linux can catch a missing re-arm. A macOS folder watch follows the path, so the old watch sees the new folder too.
  test("a replaced folder is watched again once a run starts (#105)", async () => {
    const { dir, changes, inputs } = watcher();
    const path = join(dir, "sub", "data.csv");
    mkdirSync(join(dir, "sub"));
    writeFileSync(path, "1");
    inputs.set(new Set([path]));
    await Bun.sleep(100);
    renameSync(join(dir, "sub"), join(dir, "old"));
    mkdirSync(join(dir, "sub"));
    writeFileSync(path, "2");
    inputs.check();
    await Bun.sleep(300); // the old folder's events, if any
    expect(changes).toEqual([path]);
    writeFileSync(path, "3");
    await reported(changes, 2);
    expect(changes).toEqual([path, path]);
  });

  test("a change made just after the watch started is reported, though macOS drops its event", async () => {
    const { dir, changes, inputs } = watcher();
    const paths = Array.from({ length: 24 }, (_, i) => join(dir, `d${i}`, "data.csv"));
    for (const path of paths) {
      mkdirSync(dirname(path));
      writeFileSync(path, "1");
    }
    await Bun.sleep(300); // macOS reports changes made just before a watch, which would hide the drop
    // macOS drops most of them when watches start one after another, as runs that read new folders do.
    for (const [i, path] of paths.entries()) {
      inputs.set(new Set(paths.slice(0, i + 1)));
      writeFileSync(path, "2");
    }
    await reported(changes, paths.length);
    expect(changes.toSorted()).toEqual(paths.toSorted());
  });
});
