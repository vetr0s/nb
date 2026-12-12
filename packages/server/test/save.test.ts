// Saving client edits, and merging them with outside edits made before they were saved.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ClientOp, KernelRequest, ServerBroadcast } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { NotebookFile } from "../src/session/file.ts";
import { Session, type SessionKernel } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";
import { failFolderSync } from "./fixtures/on-sync.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const NOTEBOOK = "# %%\na = 1\n\n# %%\nb = 2\n\n# %%\nc = 3\n";

interface Setup {
  session: Session;
  client: FakeClient;
  /** The code sent to the kernel, which never finishes a run. */
  ran: string[];
  /** An edit made against the snapshot `version`. */
  edit: (cellId: string, source: string, version?: number) => void;
}

function setup(text = NOTEBOOK): Setup {
  const ran: string[] = [];
  const kernel: SessionKernel = {
    ready: true,
    send: (request: KernelRequest) => void (request.type === "execute" && ran.push(request.code)),
    onMessage: () => () => {},
    onExit: () => () => {},
    interrupt: () => {},
    restart: async () => {},
    stop: async () => {},
    shutdown: async () => {},
  };
  const session = new Session({ project: tmpdir(), path: "demo.nb.py", text, kernel, db: openDb(":memory:") });
  cleanups.push(() => session.stopWatching());
  const client = new FakeClient();
  session.join(client);
  client.clear();
  return { session, client, ran, edit: (cellId, source, version = 0) => session.apply(client, { type: "edit", cellId, source, version }) };
}

async function setupFile(text = NOTEBOOK): Promise<Setup & { path: string }> {
  const dir = mkdtempSync(join(tmpdir(), "nb-save-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "demo.nb.py");
  writeFileSync(path, text);
  const file = new NotebookFile(path);
  const made = setup(await file.read());
  made.session.follow(file);
  return { ...made, path };
}

async function fileBecomes(path: string, text: string): Promise<void> {
  const deadline = performance.now() + 4000;
  while (readFileSync(path, "utf8") !== text && performance.now() < deadline) await Bun.sleep(5);
  expect(readFileSync(path, "utf8")).toBe(text);
}

const conflicts = (client: FakeClient): string[] => client.got.flatMap((m) => (m.type === "conflict" ? [m.cellId] : []));
const saveState = (m: ServerBroadcast): boolean => m.type === "save";

describe("saving", () => {
  test("every kind of client edit reaches the file", async () => {
    const { session, client, path, edit } = await setupFile();
    edit("c1", "a = 10\n");
    await fileBecomes(path, "# %%\na = 10\n\n# %%\nb = 2\n\n# %%\nc = 3\n");
    const ops: ClientOp[] = [
      { type: "insert", after: "c1", kind: "md", source: "Notes\n" },
      { type: "move", cellId: "c3", after: null },
      { type: "delete", cellId: "c2" },
    ];
    for (const op of ops) session.apply(client, op);
    await fileBecomes(path, "# %%\nc = 3\n\n# %%\na = 10\n\n# %% [md]\n# Notes\n");
    expect(client.types()).toEqual(["cellEdited", "cellInserted", "cellMoved", "cellDeleted"]);
  });

  test("opening and running write nothing, so a hand-written file keeps its spacing", async () => {
    const text = "# %%   hide\na = 1\n# %%\nb = 2\n";
    const { session, client, path } = await setupFile(text);
    session.apply(client, { type: "run", cellIds: ["c1"] });
    await session.close();
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("a byte order mark stays in the file, and out of the code that runs (#25)", async () => {
    const { session, client, ran, path, edit } = await setupFile(`\uFEFF${NOTEBOOK}`);
    session.apply(client, { type: "run", cellIds: ["c1"] });
    expect(ran).toEqual(["a = 1\n"]);
    edit("c2", "b = 20\n");
    await fileBecomes(path, `\uFEFF${NOTEBOOK.replace("b = 2", "b = 20")}`);
  });

  test("a byte order mark that an outside edit adds stays through the next save (#25)", async () => {
    const { client, path, edit } = await setupFile();
    const merged = client.next((m) => m.type === "snapshot");
    writeFileSync(path, `\uFEFF${NOTEBOOK}`);
    await merged;
    edit("c2", "b = 20\n", 1);
    await fileBecomes(path, `\uFEFF${NOTEBOOK.replace("b = 2", "b = 20")}`);
  });

  test("a Jupytext title reaches clients, and a pin keeps it (#46)", () => {
    const { session, client } = setup("# %% Load data: step 1\na = 1\n");
    const late = new FakeClient();
    session.join(late);
    expect(late.got[0]).toMatchObject({ type: "snapshot", cells: [{ id: "c1", title: "Load data: step 1", attrs: [] }] });
    session.apply(client, { type: "pin", cellId: "c1", path: "figures/a.svg", size: null });
    expect(session.text()).toBe('# %% Load data: step 1 pin="figures/a.svg"\na = 1\n');
  });

  test("close saves the edits that are not in the file yet", async () => {
    const { session, path, edit } = await setupFile();
    edit("c1", "a = 10\n");
    edit("c2", "b = 20\n");
    await session.close();
    expect(readFileSync(path, "utf8")).toBe("# %%\na = 10\n\n# %%\nb = 20\n\n# %%\nc = 3\n");
  });

  test("close merges an outside edit the watcher hasn't reported, and runs nothing", async () => {
    const { session, path, ran, edit } = await setupFile();
    writeFileSync(path, NOTEBOOK.replace("c = 3", "c = 30"));
    edit("c1", "a = 10\n");
    await session.close();
    expect(readFileSync(path, "utf8")).toBe("# %%\na = 10\n\n# %%\nb = 2\n\n# %%\nc = 30\n");
    expect(ran).toEqual([]);
  });

  test("a failed save is reported, also to late joiners, until a later one works", async () => {
    const { session, client, path, edit } = await setupFile();
    const failed = client.next(saveState);
    edit("c1", "# %% not a marker\n");
    const report = await failed;
    expect(report).toEqual({ type: "save", error: expect.stringContaining("would read back as a cell marker") });
    expect(readFileSync(path, "utf8")).toBe(NOTEBOOK);
    const late = new FakeClient();
    session.join(late);
    expect(late.got.slice(-2)).toEqual([report, { type: "joined" }]);
    const worked = client.next(saveState);
    edit("c1", "a = 10\n");
    expect(await worked).toEqual({ type: "save", error: null });
    expect(readFileSync(path, "utf8")).toBe(NOTEBOOK.replace("a = 1", "a = 10"));
  });

  test("after a failed folder sync, an outside edit duplicates no cell and runs none of the client's", async () => {
    const { session, client, path, ran, edit } = await setupFile();
    const restore = await failFolderSync(dirname(path), "EIO");
    cleanups.push(restore);
    const unsynced = client.next(saveState);
    session.apply(client, { type: "insert", after: "c1", kind: "code", source: "new = 1\n" });
    edit("c2", "b = 20\n");
    const report = await unsynced;
    const saved = "# %%\na = 1\n\n# %%\nnew = 1\n\n# %%\nb = 20\n\n# %%\nc = 3\n";
    await fileBecomes(path, saved);
    await session["saved"];

    const merged = client.next((m) => m.type === "snapshot");
    writeFileSync(path, saved.replace("c = 3", "c = 30"));
    await merged;
    expect(session.cellIds()).toEqual(["c1", "c4", "c2", "c3"]);
    expect(session.text()).toBe(saved.replace("c = 3", "c = 30"));
    expect(ran).toEqual(["c = 30\n"]);
    expect(conflicts(client)).toEqual([]);
    expect(report).toEqual({ type: "save", error: expect.stringMatching(/was saved, but .*EIO/) });

    restore();
    const synced = client.next(saveState);
    edit("c1", "a = 10\n");
    expect(await synced).toEqual({ type: "save", error: null });
  });

  test("edits lost because the last save failed are logged on close", async () => {
    const { session, edit } = await setupFile();
    const log = spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => log.mockRestore());
    edit("c1", "# %% not a marker\n");
    await session.close();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("demo.nb.py"));
  });
});

describe("promoting scratch code", () => {
  test("a promoted entry becomes the last cell, for every client and in the file", async () => {
    const { session, client, path, ran } = await setupFile();
    for (const source of ["d = 4\n", "e = 5\n"]) session.apply(client, { type: "scratch", source });
    const other = new FakeClient();
    session.join(other);
    client.clear();
    other.clear();

    const promote: ClientOp = { type: "promote", entryId: "c4" };
    session.apply(client, promote);
    const saved = `${NOTEBOOK}\n# %%\nd = 4\n`;
    await fileBecomes(path, saved);
    for (const { got } of [client, other]) {
      expect(got).toEqual([
        { type: "cellInserted", after: "c3", cell: { id: "c6", kind: "code", source: "d = 4\n", attrs: [] } },
        { type: "scratchRemoved", entryId: "c4" },
      ]);
    }
    expect(ran).toEqual(["d = 4\n"]); // as scratch code

    client.clear();
    other.clear();
    session.apply(client, promote);
    expect(client.got).toEqual([{ type: "rejected", op: promote, message: expect.stringContaining("This scratch entry is gone.") }]);
    expect(other.got).toEqual([]);
    await session.close();
    expect(readFileSync(path, "utf8")).toBe(saved);
  });

  test("an entry can be promoted into an empty notebook", () => {
    const { session, client } = setup("");
    session.apply(client, { type: "scratch", source: "d = 4\n" });
    client.clear();
    session.apply(client, { type: "promote", entryId: "c1" });
    expect(client.got).toEqual([
      { type: "cellInserted", after: null, cell: { id: "c2", kind: "code", source: "d = 4\n", attrs: [] } },
      { type: "scratchRemoved", entryId: "c1" },
    ]);
  });

  test("an entry with a cell marker in it is not promoted, as no save would work after that", async () => {
    const { session, client, path, edit } = await setupFile();
    const source = "d = 4\n# %% c\nc = 3\n";
    session.apply(client, { type: "scratch", source });
    client.clear();
    const promote: ClientOp = { type: "promote", entryId: "c4" };
    session.apply(client, promote);
    const message = 'This entry has a line that would start another cell in the file: "# %% c". Run its code again without that line, then promote that entry.';
    expect(client.got).toEqual([{ type: "rejected", op: promote, message }]);
    const late = new FakeClient();
    session.join(late);
    expect(late.got).toContainEqual({ type: "scratch", entries: [{ id: "c4", source, at: expect.any(Number) }] });
    edit("c1", "a = 10\n");
    await fileBecomes(path, NOTEBOOK.replace("a = 1", "a = 10"));
  });
});

describe("an outside edit before the client's edit was saved (#89, #95)", () => {
  test("edits to different cells both reach the file, and only the outside one runs", async () => {
    const { client, path, ran, edit } = await setupFile();
    writeFileSync(path, NOTEBOOK.replace("c = 3", "c = 30"));
    edit("c1", "a = 10\n"); // before the watcher reports the write
    await fileBecomes(path, "# %%\na = 10\n\n# %%\nb = 2\n\n# %%\nc = 30\n");
    expect(ran).toEqual(["c = 30\n"]);
    expect(conflicts(client)).toEqual([]);
  });

  test("edits to the same cell are both kept, and the conflict is reported", async () => {
    const { session, client, path, ran, edit } = await setupFile();
    writeFileSync(path, NOTEBOOK.replace("# %%\nb = 2", '# %% pin="b.svg"\nb = 200'));
    edit("c2", "b = 20\n");
    await fileBecomes(path, '# %%\na = 1\n\n# %% pin="b.svg"\nb = 200\n\n# %%\nb = 20\n\n# %%\nc = 3\n');
    expect(session.cellIds()).toEqual(["c1", "c2", "c4", "c3"]);
    expect(client.got).toContainEqual({ type: "conflict", cellId: "c4", message: expect.stringContaining("delete the other") });
    expect(ran).toEqual(["b = 200\n"]);
  });

  test("the same edit on both sides is no conflict", () => {
    const { session, client, edit } = setup();
    edit("c2", "b = 20");
    session.reload(NOTEBOOK.replace("b = 2", "b = 20"));
    expect(session.cellIds()).toEqual(["c1", "c2", "c3"]);
    expect(conflicts(client)).toEqual([]);
  });

  test("a marker changed outside is kept with the client's source, which doesn't run", () => {
    const { session, client, ran, edit } = setup();
    edit("c1", "a = 10\n");
    edit("c2", "b = 20\n");
    session.reload(NOTEBOOK.replace("# %%\na", "# %% hide\na").replace("# %%\nb", "# %% pin=b.svg\nb"));
    expect(session.text()).toBe("# %% hide\na = 10\n\n# %% pin=b.svg\nb = 20\n\n# %%\nc = 3\n");
    expect(conflicts(client)).toEqual([]);
    expect(ran).toEqual([]);
  });

  test("the client's inserts, moves and deletes survive an outside edit and insert", () => {
    const { session, client } = setup();
    session.apply(client, { type: "insert", after: "c1", kind: "code", source: "new = 1\n" });
    session.apply(client, { type: "move", cellId: "c3", after: null });
    session.apply(client, { type: "delete", cellId: "c2" });
    session.reload("# %%\na = 100\n\n# %%\nb = 2\n\n# %%\nc = 3\n\n# %%\nd = 4\n");
    expect(session.text()).toBe("# %%\nc = 3\n\n# %%\nd = 4\n\n# %%\na = 100\n\n# %%\nnew = 1\n");
    expect(conflicts(client)).toEqual([]);
  });

  test("an outside reorder is followed, and the client's new cell stays below its neighbor", () => {
    const { session, client } = setup();
    session.apply(client, { type: "insert", after: "c1", kind: "code", source: "new = 1\n" });
    session.reload("# %%\nc = 3\n\n# %%\na = 1\n\n# %%\nb = 2\n");
    expect(session.text()).toBe("# %%\nc = 3\n\n# %%\na = 1\n\n# %%\nnew = 1\n\n# %%\nb = 2\n");
  });

  test("a cell edited here and removed outside is kept and reported", () => {
    const { session, client, edit } = setup();
    edit("c2", "b = 20\n");
    session.reload("# %%\na = 1\n\n# %%\nc = 3\n");
    expect(session.text()).toBe("# %%\na = 1\n\n# %%\nb = 20\n\n# %%\nc = 3\n");
    expect(client.got).toContainEqual({ type: "conflict", cellId: "c2", message: expect.stringContaining("removed from the file") });
  });

  test("a cell deleted here and edited outside comes back and is reported", () => {
    const { session, client } = setup();
    session.apply(client, { type: "delete", cellId: "c2" });
    session.reload(NOTEBOOK.replace("b = 2", "b = 200"));
    expect(session.text()).toBe(NOTEBOOK.replace("b = 2", "b = 200"));
    expect(client.got).toContainEqual({ type: "conflict", cellId: "c2", message: expect.stringContaining("deleted here") });
  });

  test("a saved cell without a final newline doesn't run when another cell changes", async () => {
    const { path, ran, edit } = await setupFile();
    edit("c1", "a = 10");
    const saved = NOTEBOOK.replace("a = 1", "a = 10");
    await fileBecomes(path, saved);
    // Through the file, because calling `reload` here could overtake the end of the save.
    writeFileSync(path, saved.replace("c = 3", "c = 30"));
    const deadline = performance.now() + 4000;
    while (ran.length === 0 && performance.now() < deadline) await Bun.sleep(5);
    expect(ran).toEqual(["c = 30\n"]);
  });
});

describe("an edit made before its client saw an outside edit", () => {
  const edited = (client: FakeClient): ServerBroadcast[] => client.got.filter((m) => m.type === "cellEdited" || m.type === "cellInserted");

  test("snapshots count outside edits, and a late joiner gets the current version", () => {
    const { session, client } = setup();
    const first = new FakeClient();
    session.join(first);
    expect(first.got[0]).toMatchObject({ type: "snapshot", version: 0 });
    session.reload(NOTEBOOK.replace("b = 2", "b = 20"));
    expect(client.got[0]).toMatchObject({ type: "snapshot", version: 1 });
    const late = new FakeClient();
    session.join(late);
    expect(late.got[0]).toMatchObject({ type: "snapshot", version: 1 });
  });

  test("an edit against the current version, or after a marker-only outside change, is a plain edit", () => {
    const current = setup();
    current.session.reload(NOTEBOOK.replace("b = 2", "b = 200"));
    current.client.clear();
    current.edit("c2", "b = 20\n", 1);
    expect(edited(current.client)).toEqual([{ type: "cellEdited", cellId: "c2", source: "b = 20\n" }]);
    expect(conflicts(current.client)).toEqual([]);
    expect(current.session.text()).toBe(NOTEBOOK.replace("b = 2", "b = 20"));

    const marker = setup();
    marker.session.reload(NOTEBOOK.replace("# %%\na", "# %% hide\na"));
    marker.client.clear();
    marker.edit("c1", "a = 10\n", 0);
    expect(edited(marker.client)).toEqual([{ type: "cellEdited", cellId: "c1", source: "a = 10\n" }]);
    expect(conflicts(marker.client)).toEqual([]);
    expect(marker.session.text()).toBe(NOTEBOOK.replace("# %%\na = 1", "# %% hide\na = 10"));
  });

  test("an edit against an older version of the cell goes into a new cell below, with a conflict", async () => {
    const { session, client, path, ran, edit } = await setupFile();
    const merged = client.next((m) => m.type === "snapshot");
    writeFileSync(path, NOTEBOOK.replace("b = 2", "b = 200"));
    await merged;
    ran.length = 0; // the outside change re-runs c2
    client.clear();
    edit("c2", "b = 20\n", 0);
    expect(session.cellIds()).toEqual(["c1", "c2", "c4", "c3"]);
    expect(client.got.filter((m) => m.type !== "freshness")).toEqual([
      { type: "cellInserted", after: "c2", cell: { id: "c4", kind: "code", source: "b = 20\n", attrs: [] } },
      { type: "conflict", cellId: "c4", message: expect.stringContaining("delete the other") },
    ]);
    expect(session.text()).toContain("# %%\nb = 200\n");
    await fileBecomes(path, "# %%\na = 1\n\n# %%\nb = 200\n\n# %%\nb = 20\n\n# %%\nc = 3\n");
    expect(ran).toEqual([]);
  });

  test("a second edit against the same older version goes into the same new cell", () => {
    const { session, client, edit } = setup();
    session.reload(NOTEBOOK.replace("b = 2", "b = 200"));
    client.clear();
    edit("c2", "b = 3", 0);
    edit("c2", "b = 30", 0);
    expect(session.text()).toBe("# %%\na = 1\n\n# %%\nb = 200\n\n# %%\nb = 30\n\n# %%\nc = 3\n");
    expect(client.types().filter((type) => type === "cellInserted")).toEqual(["cellInserted"]);
    expect(edited(client).at(-1)).toEqual({ type: "cellEdited", cellId: "c4", source: "b = 30" });
    expect(conflicts(client)).toEqual(["c4"]);
  });

  test("late edits go into the cell a merge made, and into a new one once the file changes the cell again", () => {
    const { session, client, edit } = setup();
    edit("c2", "b = 20\n", 0);
    session.reload(NOTEBOOK.replace("b = 2", "b = 200"));
    expect(conflicts(client)).toEqual(["c4"]);
    client.clear();
    edit("c2", "b = 21\n", 0);
    expect(edited(client)).toEqual([{ type: "cellEdited", cellId: "c4", source: "b = 21\n" }]);

    session.reload(NOTEBOOK.replace("b = 2", "b = 2000"));
    client.clear();
    edit("c2", "b = 22\n", 1);
    expect(edited(client)).toEqual([{ type: "cellInserted", after: "c2", cell: { id: "c5", kind: "code", source: "b = 22\n", attrs: [] } }]);
    expect(session.text()).toBe("# %%\na = 1\n\n# %%\nb = 2000\n\n# %%\nb = 22\n\n# %%\nb = 21\n\n# %%\nc = 3\n");
  });

  test("an edit against an older version with the file's text is a plain edit", () => {
    const { session, client, edit } = setup();
    session.reload(NOTEBOOK.replace("b = 2", "b = 200"));
    client.clear();
    edit("c2", "b = 200\n", 0);
    expect(edited(client)).toEqual([{ type: "cellEdited", cellId: "c2", source: "b = 200\n" }]);
    expect(conflicts(client)).toEqual([]);
    expect(session.cellIds()).toEqual(["c1", "c2", "c3"]);
  });
});
