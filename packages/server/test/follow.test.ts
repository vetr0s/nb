import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerBroadcast } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { NotebookFile } from "../src/session/file.ts";
import { KernelProcess } from "../src/kernel/process.ts";
import { Session, cellHash } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const python = process.env.NB_TEST_PYTHON ?? "python3";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const NOTEBOOK = "# %%\na = 1\n\n# %% [md]\n# Notes\n\n# %%\nb = a + 1\n\n# %%\nprint(b)\n";

function setup(text = NOTEBOOK): { session: Session; client: FakeClient; leave: () => void; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "nb-follow-"));
  const kernel = new KernelProcess({ python, cwd: dir, env: { NB_BLOB_DIR: join(dir, "blobs") } });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => kernel.shutdown());
  const session = new Session({ project: dir, path: "demo.nb.py", text, kernel, db: openDb(":memory:") });
  cleanups.push(() => session.stopWatching());
  const client = new FakeClient();
  const leave = session.join(client);
  client.clear();
  return { session, client, leave, dir };
}

function snapshotIds(client: FakeClient): string[][] {
  return client.got.filter((m) => m.type === "snapshot").map((m) => (m.type === "snapshot" ? m.cells.map((c) => c.id) : []));
}

function started(client: FakeClient): string[] {
  return client.got.flatMap((m) => (m.type === "runStarted" ? [m.cellId] : []));
}

const idle = (m: ServerBroadcast): boolean => m.type === "kernel" && m.state === "idle";

/** Resolves once the watcher has read the file after now. A check waits for saves, so it reads what they wrote. */
function nextCheck(file: NotebookFile): Promise<void> {
  const checkOnce = file["checkOnce"].bind(file);
  return new Promise((resolve) => {
    file["checkOnce"] = async () => {
      await checkOnce();
      file["checkOnce"] = checkOnce;
      resolve();
    };
  });
}

/** Run the given cells to completion, then forget what the client saw. */
async function runFirst(session: Session, client: FakeClient, cellIds: string[]): Promise<void> {
  const done = client.next(idle);
  session.apply(client, { type: "run", cellIds });
  await done;
  client.clear();
}

describe("follow mode", () => {
  test("an edited cell keeps its id, re-runs alone, and cells below are marked order", async () => {
    const { session, client } = setup();
    await runFirst(session, client, ["c1", "c3", "c4"]);
    const done = client.next(idle);
    session.reload(NOTEBOOK.replace("b = a + 1", "b = a + 2"));
    await done;
    expect(snapshotIds(client)).toEqual([["c1", "c2", "c3", "c4"]]);
    expect(started(client)).toEqual(["c3"]);
    // c3 is stale until its re-run starts; c4 stays order since c3 re-ran after it.
    expect(client.got.filter((m) => m.type === "freshness")).toEqual([
      { type: "freshness", cells: [{ cellId: "c3", state: "stale" }, { cellId: "c4", state: "order" }] },
      { type: "freshness", cells: [{ cellId: "c3", state: "fresh" }] },
    ]);
    expect(session.text()).toBe(NOTEBOOK.replace("b = a + 1", "b = a + 2"));
  });

  test("a reorder alone runs nothing", () => {
    const { session, client } = setup();
    session.reload("# %%\nprint(b)\n\n# %%\na = 1\n\n# %% [md]\n# Notes\n\n# %%\nb = a + 1\n");
    expect(snapshotIds(client)).toEqual([["c4", "c1", "c2", "c3"]]);
    expect(client.types()).toEqual(["snapshot"]);
  });

  test("an added code cell gets a new id and runs; a deleted cell is gone and runs nothing", async () => {
    const { session, client } = setup();
    await runFirst(session, client, ["c1", "c3", "c4"]);
    const done = client.next(idle);
    // The markdown cell goes; a code cell is added at the end (another gap,
    // so the matcher doesn't pair them as an edit).
    session.reload("# %%\na = 1\n\n# %%\nb = a + 1\n\n# %%\nprint(b)\n\n# %%\nc = 3\n");
    await done;
    expect(snapshotIds(client)).toEqual([["c1", "c3", "c4", "c5"]]);
    expect(started(client)).toEqual(["c5"]);
    expect(client.types().filter((t) => t === "freshness")).toEqual([]); // nothing below the new cell
  });

  test("a cell replaced in the same place is an edit and re-runs", async () => {
    const { session, client } = setup();
    await runFirst(session, client, ["c1", "c3", "c4"]);
    const done = client.next(idle);
    session.reload("# %%\na = 1\n\n# %%\nc = 3\n\n# %%\nb = a + 1\n\n# %%\nprint(b)\n");
    await done;
    expect(snapshotIds(client)).toEqual([["c1", "c2", "c3", "c4"]]);
    expect(started(client)).toEqual(["c2"]);
    expect(client.got).toContainEqual({
      type: "freshness",
      cells: [
        { cellId: "c3", state: "order" },
        { cellId: "c4", state: "order" },
      ],
    });
  });

  test("a queued cell edited on disk runs once, with the new code", async () => {
    const { session, client } = setup("# %%\nimport time\nprint('go')\ntime.sleep(0.3)\n\n# %%\nprint('old')\n");
    const going = client.next((m) => m.type === "output" && m.cellId === "c1");
    const done = client.next(idle);
    session.apply(client, { type: "run", cellIds: ["c1", "c2"] });
    await going;
    session.reload("# %%\nimport time\nprint('go')\ntime.sleep(0.3)\n\n# %%\nprint('new')\n");
    await done;
    expect(started(client)).toEqual(["c1", "c2"]);
    const printed = client.got.flatMap((m) =>
      m.type === "output" && m.cellId === "c2" && m.output.kind === "stream" ? [m.output.text] : [],
    );
    expect(printed.join("")).toBe("new\n");
  });

  test("markdown edits run nothing", () => {
    const { session, client } = setup();
    session.reload(NOTEBOOK.replace("# Notes", "# More notes"));
    expect(snapshotIds(client)).toEqual([["c1", "c2", "c3", "c4"]]);
    expect(started(client)).toEqual([]);
  });

  test("a kind-only or pin change counts as an edit (#50)", async () => {
    const code = { kind: "code" as const, source: "x\n", attrs: [] };
    expect(cellHash(code)).not.toBe(cellHash({ ...code, kind: "md" }));
    expect(cellHash(code)).not.toBe(cellHash({ ...code, attrs: [{ key: "pin", value: "a.svg", raw: "pin=a.svg" }] }));
    expect(cellHash(code)).toBe(cellHash({ ...code, attrs: [{ key: "hide", value: null, raw: "hide" }] }));
    const { session, client } = setup("# %% [md]\n# print('was md')\n\n# %%\nx = 1\n");
    const done = client.next(idle);
    session.reload("# %%\nprint('was md')\n\n# %%\nx = 1\n");
    await done;
    expect(snapshotIds(client)).toEqual([["c1", "c2"]]);
    expect(started(client)).toEqual(["c1"]);
  });

  test("the watcher feeds outside edits in, and the session's own saves are ignored (#86)", async () => {
    const { session, client, dir } = setup();
    const path = join(dir, "demo.nb.py");
    writeFileSync(path, NOTEBOOK);
    const file = new NotebookFile(path);
    await file.read();
    session.follow(file);
    session.apply(client, { type: "edit", cellId: "c1", source: "a = 10\n", version: 0 });
    const checked = nextCheck(file);
    await file.save(session.text());
    await checked;
    expect(client.types()).toEqual(["cellEdited"]); // no reload of our own save
    const done = client.next(idle);
    writeFileSync(path, session.text().replace("print(b)", "print(b * 2)"));
    await done;
    expect(started(client)).toEqual(["c4"]);
    expect(client.got).toContainEqual(expect.objectContaining({ type: "output", cellId: "c4" }));
  });

  test("a deleted file leaves the document alone, and the next save writes it back (#86)", async () => {
    const { session, client, dir } = setup();
    const path = join(dir, "demo.nb.py");
    writeFileSync(path, NOTEBOOK);
    const file = new NotebookFile(path);
    await file.read();
    session.follow(file);
    rmSync(path);
    await Bun.sleep(300);
    expect(client.got).toEqual([]);
    expect(session.text()).toBe(NOTEBOOK);
    await file.save(session.text());
    await Bun.sleep(300);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(NOTEBOOK);
    expect(client.got).toEqual([]); // our own save is not a reload
  });

  test("on a dead kernel a changed cell can't run and shows as stale (#92)", async () => {
    const { session, client } = setup("# %%\nx = 1\n\n# %%\nimport os\nos._exit(1)\n");
    await runFirst(session, client, ["c1"]);
    const dead = client.next((m) => m.type === "kernel" && m.state === "dead");
    session.apply(client, { type: "run", cellIds: ["c2"] });
    await dead;
    expect(client.got).toContainEqual({ type: "freshness", cells: [{ cellId: "c1", state: "order" }, { cellId: "c2", state: "order" }] }); // #101
    client.clear();
    session.reload("# %%\nx = 2\n\n# %%\nimport os\nos._exit(1)\n");
    expect(started(client)).toEqual([]);
    expect(client.got).toContainEqual({ type: "freshness", cells: [{ cellId: "c1", state: "stale" }] });
  });

  test("with no client or only headless ones, a changed cell shows as stale and doesn't run", async () => {
    const { session, client, leave } = setup();
    await runFirst(session, client, ["c1"]);
    leave();
    session.reload(NOTEBOOK.replace("a = 1", "a = 2"));
    const headless = new FakeClient();
    session.join({ headless: true, send: (message) => headless.send(message) });
    expect(headless.got[1]).toEqual({ type: "kernel", state: "idle" });
    expect(headless.got.slice(-2)).toEqual([{ type: "freshness", cells: [{ cellId: "c1", state: "stale" }] }, { type: "joined" }]);
    headless.clear();
    session.reload(NOTEBOOK.replace("a = 1", "a = 3"));
    expect(headless.types()).toEqual(["snapshot"]);

    session.join(client); // it follows the file again
    client.clear();
    const done = client.next(idle);
    session.reload(NOTEBOOK.replace("a = 1", "a = 4"));
    await done;
    expect(started(client)).toEqual(["c1"]);
  });

  test("a change to a queued cell of a Run all drops the op's cells after it, as a failure does, so the changed cell re-runs next", async () => {
    const wait = "import os, time\nprint('go')\nwhile not os.path.exists('go'): time.sleep(0.01)\n";
    const text = `# %%\n${wait}\n# %%\nb = 1\n\n# %%\nc = b\n\n# %%\nd = 1\n`;
    const { session, client, dir } = setup(text);
    const going = client.next((m) => m.type === "output" && m.cellId === "c1");
    session.apply(client, { type: "run", cellIds: ["c1", "c2", "c3"] });
    session.apply(client, { type: "run", cellIds: ["c4"] }); // another op goes on
    await going;
    session.reload(text.replace("b = 1", "b = 2"));
    const done = client.next(idle);
    writeFileSync(join(dir, "go"), "");
    await done;
    expect(started(client)).toEqual(["c1", "c4", "c2"]);
    expect(client.got.filter((m) => m.type === "rejected")).toEqual([
      { type: "rejected", op: { type: "run", cellIds: ["c2"] }, message: expect.stringContaining("it changed in the file first") },
      { type: "rejected", op: { type: "run", cellIds: ["c3"] }, message: expect.stringContaining("after one that changed in the file") },
    ]);
  });

  test("a change to the running cell of a Run all drops the op's queued cells, so the changed cell re-runs next", async () => {
    const wait = "import os, time\nprint('go')\nwhile not os.path.exists('go'): time.sleep(0.01)\n";
    const text = `# %%\n${wait}a = 1\n\n# %%\nb = a\n\n# %%\nc = b\n`;
    const { session, client, dir } = setup(text);
    const going = client.next((m) => m.type === "output" && m.cellId === "c1");
    session.apply(client, { type: "run", cellIds: ["c1", "c2", "c3"] });
    await going;
    session.reload(text.replace("a = 1", "a = 2"));
    const done = client.next(idle);
    writeFileSync(join(dir, "go"), "");
    await done;
    expect(started(client)).toEqual(["c1", "c1"]);
    expect(client.got.filter((m) => m.type === "rejected")).toEqual([
      { type: "rejected", op: { type: "run", cellIds: ["c2", "c3"] }, message: expect.stringContaining("after one that changed in the file") },
    ]);
  });

  test("a change to a cell that a Run all already ran drops the op's queued cells", async () => {
    const wait = "import os, time\nprint('go')\nwhile not os.path.exists('go'): time.sleep(0.01)\n";
    const text = `# %%\na = 1\n\n# %%\n${wait}\n# %%\nc = a\n`;
    const { session, client, dir } = setup(text);
    const going = client.next((m) => m.type === "output" && m.cellId === "c2");
    session.apply(client, { type: "run", cellIds: ["c1", "c2", "c3"] });
    await going;
    session.reload(text.replace("a = 1", "a = 2"));
    const done = client.next(idle);
    writeFileSync(join(dir, "go"), "");
    await done;
    expect(started(client)).toEqual(["c1", "c2", "c1"]);
    expect(client.got.filter((m) => m.type === "rejected")).toEqual([
      { type: "rejected", op: { type: "run", cellIds: ["c3"] }, message: expect.stringContaining("after one that changed in the file") },
    ]);
  });

  test("a client joining late gets the freshness of non-fresh cells (#78)", async () => {
    const { session, client } = setup();
    await runFirst(session, client, ["c1", "c3"]);
    session.apply(client, { type: "edit", cellId: "c1", source: "a = 5\n", version: 0 });
    const late = new FakeClient();
    session.join(late);
    expect(late.got.slice(-2)).toEqual([{ type: "freshness", cells: [{ cellId: "c1", state: "stale" }, { cellId: "c3", state: "order" }] }, { type: "joined" }]);
  });

  test("deleting a code cell marks the code cells below it order (#92)", async () => {
    const { session, client } = setup();
    await runFirst(session, client, ["c1", "c3", "c4"]);
    session.apply(client, { type: "delete", cellId: "c3" });
    expect(client.got).toContainEqual({ type: "freshness", cells: [{ cellId: "c4", state: "order" }] });
    // Running it again makes it fresh.
    const done = client.next(idle);
    session.apply(client, { type: "run", cellIds: ["c4"] });
    await done;
    expect(client.got).toContainEqual({ type: "freshness", cells: [{ cellId: "c4", state: "fresh" }] });
    // Deleting a markdown cell marks nothing.
    client.clear();
    session.apply(client, { type: "delete", cellId: "c2" });
    expect(client.types()).toEqual(["cellDeleted"]);
  });

  test("an outside edit that removes a cell marks the cells below it order (#92)", async () => {
    const { session, client } = setup();
    await runFirst(session, client, ["c1", "c3", "c4"]);
    session.reload("# %%\na = 1\n\n# %% [md]\n# Notes\n\n# %%\nprint(b)\n");
    expect(started(client)).toEqual([]);
    expect(client.got).toContainEqual({ type: "freshness", cells: [{ cellId: "c4", state: "order" }] });
  });

  test("in a freshly opened notebook, running one later cell leaves it fresh", async () => {
    const { session, client } = setup();
    await runFirst(session, client, ["c4"]);
    expect(client.got).toEqual([]); // no freshness change at all
  });
});
