import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerBroadcast } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { KernelProcess } from "../src/kernel/process.ts";
import { InputWatcher, isWatchable } from "../src/session/inputs.ts";
import { Session } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const python = process.env.NB_TEST_PYTHON ?? "python3";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const idle = (m: ServerBroadcast): boolean => m.type === "kernel" && m.state === "idle";

function setup(text: string): { session: Session; client: FakeClient; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "nb-inputs-"));
  writeFileSync(join(dir, "data.csv"), "a,b\n1,2\n");
  writeFileSync(join(dir, "other.csv"), "x\n");
  const kernel = new KernelProcess({ python, cwd: dir, env: { NB_BLOB_DIR: join(dir, "blobs") } });
  const session = new Session({ project: dir, path: "demo.nb.py", text, kernel, db: openDb(":memory:") });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => kernel.shutdown());
  cleanups.push(() => session.stopWatching());
  const client = new FakeClient();
  session.join(client);
  return { session, client, dir };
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

  test("system, cache and config folders are never watched (#61)", () => {
    for (const path of ["/home/me/project/data.csv", "/opt/project/data.csv", "/var/www/app/data.csv", "/var/folders/xy/T/nb/data.csv"]) {
      expect(isWatchable(path)).toBe(true);
    }
    for (const path of [
      "/usr/share/fonts/opentype/inter/Inter-Regular.otf",
      "/etc/localtime",
      "/var/cache/fontconfig/x.cache",
      "/sys/fs/cgroup/cpu.max",
      join(homedir(), ".cache", "matplotlib", "fontlist.json"),
      join(homedir(), ".config", "matplotlib", "matplotlibrc"),
    ]) {
      expect(isWatchable(path)).toBe(false);
    }
  });
});
