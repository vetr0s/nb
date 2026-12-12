// Pinned files: what the kernel is asked to write, and what clients are told of it.
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DoneMessage, ExecuteRequest, KernelMessage, KernelRequest, PinOp, PinsBroadcast, ServerBroadcast } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { NotebookFile } from "../src/session/file.ts";
import { Session, type SessionKernel } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A kernel that ends a run when the test tells it to. */
class FakeKernel implements SessionKernel {
  private listener: (message: KernelMessage) => void = () => {};
  readonly ready = true;
  readonly ran: ExecuteRequest[] = [];

  send(request: KernelRequest): void {
    if (request.type === "execute") this.ran.push(request);
  }
  onMessage(listener: typeof this.listener): () => void {
    this.listener = listener;
    return () => {};
  }
  onExit(): () => void {
    return () => {};
  }
  interrupt(): void {}
  async restart(): Promise<undefined> {}
  async stop(): Promise<void> {}
  async shutdown(): Promise<void> {}

  /** End the run that was asked for last. */
  end(done: Partial<DoneMessage> = {}): void {
    this.listener({ type: "done", exec_id: this.ran.at(-1)?.exec_id ?? "", status: "ok", reads: [], ...done });
  }
}

interface Setup {
  session: Session;
  client: FakeClient;
  kernel: FakeKernel;
  pin: (cellId: string, path: string | null, size?: string | null) => void;
  edit: (cellId: string, source: string) => void;
  /** Run a cell to its end. */
  run: (cellId: string, done?: Partial<DoneMessage>) => void;
}

function setup(text: string, db: Database = openDb(":memory:")): Setup {
  const kernel = new FakeKernel();
  const session = new Session({ project: "/project", path: "demo.nb.py", text, kernel, db });
  cleanups.push(() => session.stopWatching());
  const client = new FakeClient();
  session.join(client);
  return {
    session,
    client,
    kernel,
    pin: (cellId, path, size = null) => session.apply(client, { type: "pin", cellId, path, size }),
    edit: (cellId, source) => session.apply(client, { type: "edit", cellId, source, version: 0 }),
    run: (cellId, done) => {
      session.apply(client, { type: "run", cellIds: [cellId] });
      kernel.end(done);
    },
  };
}

const pinErrors = (client: FakeClient): unknown[] =>
  client.got.flatMap((m) => (m.type === "runFinished" ? [m.pinError] : []));

const isPins = (m: ServerBroadcast): m is PinsBroadcast => m.type === "pins";

/** The pin states that a client was told last, as `c1 synced, c2 stale`. */
const told = (client: FakeClient): string | undefined =>
  client.got.findLast(isPins)?.cells.map(({ cellId, state }) => `${cellId} ${state}`).join(", ");

/** What a client that joins now gets before `joined`. */
function late(session: Session): ServerBroadcast[] {
  const client = new FakeClient();
  session.join(client)();
  return client.got.slice(0, -1);
}

describe("a run", () => {
  test("asks for the pin its cell had when it was queued", () => {
    const { session, client, kernel, pin } = setup(
      '# %% pin=a.svg pin-size="800 × 500" pin=other.svg\na\n\n# %% hide pin=figures/b.PNG\nb\n\n# %%\nc\n\n# %% pin="/project/d.csv"\nd\n',
    );
    session.apply(client, { type: "run", cellIds: ["c1", "c2", "c3", "c4"] });
    session.apply(client, { type: "scratch", source: "s" });
    pin("c2", "late.svg");
    pin("c3", "late.svg");
    for (let i = 0; i < 5; i++) kernel.end();
    expect(kernel.ran.map(({ code, pin }) => [code, pin])).toEqual([
      ["a\n", { path: "a.svg", size: { width: 800, height: 500 }, scale: 2 }],
      ["b\n", { path: "figures/b.PNG", scale: 2 }],
      ["c\n", undefined],
      ["d\n", { path: "/project/d.csv", scale: 2 }],
      ["s", undefined],
    ]);
  });

  test("after an outside save asks for it too", () => {
    const { session, kernel } = setup("# %%\na\n");
    session.reload("# %% pin=a.svg\na\n");
    expect(kernel.ran.map(({ pin }) => pin)).toEqual([{ path: "a.svg", scale: 2 }]);
  });

  test("tells clients why its file was not written, also one that joins later, unless it failed itself", () => {
    const { session, client, run } = setup("# %% pin=a.svg\na\n");
    run("c1", { pin_error: "No figure." });
    const finished = { type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [], pinError: "No figure." } as const;
    expect(client.got).toContainEqual(finished);
    expect(late(session)).toContainEqual(finished);
    run("c1", { status: "error", pin_error: "No figure." });
    run("c1");
    expect(pinErrors(client)).toEqual(["No figure.", undefined, undefined]);
  });

  test("a pin that can't be written is not asked for", () => {
    const causes = [
      ["pin=a.txt", "nb can't pin to a.txt. Pin to a .svg, .png, .pdf or .csv file."],
      ["pin=figures/svg", "nb can't pin to figures/svg. Pin to a .svg, .png, .pdf or .csv file."],
      ["pin=../a.svg", "../a.svg is outside the project folder. Pin to a file in it."],
      ["pin=figures/../../project2/a.svg", "figures/../../project2/a.svg is outside the project folder. Pin to a file in it."],
      ["pin=/tmp/a.svg", "/tmp/a.svg is outside the project folder. Pin to a file in it."],
      ["pin=a.svg pin-size=big", '"big" is not a size. Write it like 800x500.'],
    ];
    const { session, client, kernel, run } = setup(causes.map(([marker], i) => `# %% ${marker}\nx${i}\n`).join("\n"));
    causes.forEach((_, i) => run(`c${i + 1}`));
    const texts = causes.map(([, text]) => text);
    expect(kernel.ran.map(({ pin }) => pin)).toEqual(causes.map(() => undefined));
    expect(pinErrors(client)).toEqual(texts);
    expect(late(session).flatMap((m) => (m.type === "runFinished" ? [m.pinError] : []))).toEqual(texts as string[]);
    expect(told(client)).toBeUndefined(); // nb never tried to write them
    run("c1", { status: "error" });
    expect(pinErrors(client).at(-1)).toBeUndefined();
  });
});

describe("the pin op", () => {
  test("changes the marker, for every client and in the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-pins-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "demo.nb.py");
    const text = "a = 1\n\n# %% hide name='b'\nb = 2\n\n# %%\nc = 3\n";
    writeFileSync(path, text);
    const { session, client, kernel, pin, run } = setup(text);
    session.follow(new NotebookFile(path));
    const other = new FakeClient();
    session.join(other);
    for (const id of ["c1", "c2", "c3"]) run(id);
    const fileBecomes = async (head: string, second: string): Promise<void> => {
      const want = `${head}a = 1\n\n# %% ${second}\nb = 2\n\n# %%\nc = 3\n`;
      const deadline = performance.now() + 4000;
      while (readFileSync(path, "utf8") !== want && performance.now() < deadline) await Bun.sleep(5);
      expect(readFileSync(path, "utf8")).toBe(want);
    };

    for (const c of [client, other]) c.clear();
    pin("c1", "figures/a.svg");
    await fileBecomes('# %% pin="figures/a.svg"\n', "hide name='b'");
    for (const c of [client, other]) {
      expect(c.got).toEqual([
        { type: "cellAttrs", cellId: "c1", attrs: [{ key: "pin", value: "figures/a.svg", raw: 'pin="figures/a.svg"' }] },
        { type: "freshness", cells: [{ cellId: "c1", state: "stale" }] }, // no cell below it is out of order
        { type: "pins", cells: [{ cellId: "c1", state: "stale" }] },
      ]);
    }
    pin("c2", "b.svg", "800 × 500");
    await fileBecomes('# %% pin="figures/a.svg"\n', 'pin="b.svg" pin-size="800x500" hide name=\'b\'');
    pin("c2", "c d.png");
    await fileBecomes('# %% pin="figures/a.svg"\n', 'pin="c d.png" hide name=\'b\'');
    pin("c2", null);
    await fileBecomes('# %% pin="figures/a.svg"\n', "hide name='b'");
    pin("c1", null);
    await fileBecomes("", "hide name='b'");
    expect(other.got.at(-1)).toEqual({ type: "pins", cells: [] });
    expect(kernel.ran).toHaveLength(3); // pinning runs nothing
  });

  test("is refused for a pin that can't be", () => {
    const { session, client, pin } = setup("# %%\na\n\n# %% [md]\n# t\n\n# %% pin=\nb\n");
    const before = session.text();
    const unreadable = "can't be read";
    const cases: [cellId: string, path: string | null, size: string | null, message: string][] = [
      ["gone", "a.svg", null, "no longer exists"],
      ["gone", null, null, "no longer exists"],
      ["c2", "a.svg", null, "is markdown"],
      ["c3", "a.svg", null, unreadable],
      ["c3", null, null, unreadable],
      ["c1", "a\n.svg", null, "line break"],
      ["c1", "a\r.svg", null, "line break"],
      ["c1", "a.txt", null, "nb can't pin to a.txt. Pin to a .svg, .png, .pdf or .csv file."],
      ["c1", "", null, "nb can't pin to"],
      ["c1", "../a.svg", null, "../a.svg is outside the project folder. Pin to a file in it."],
      ["c1", "a.svg", "big", '"big" is not a size. Write it like 800x500.'],
    ];
    client.clear();
    for (const [cellId, path, size] of cases) pin(cellId, path, size);
    const refused = cases.map(([cellId, path, size, message]) => ({
      type: "rejected",
      op: { type: "pin", cellId, path, size } satisfies PinOp,
      message: expect.stringContaining(message),
    }));
    expect(client.got).toEqual(refused as unknown as ServerBroadcast[]);
    expect(session.text()).toBe(before);
  });
});

describe("an outside edit keeps a pin that isn't saved yet", () => {
  const NOTEBOOK = "# %%\na = 1\n\n# %% hide\nb = 2\n\n# %%\nc = 3\n";
  const CHANGED = "This cell's marker also changed in the file, so its pin was not changed here. Set the pin again if you still want it.";

  /** Pin c2 and reload the notebook as another program left it. Returns c2's part of the text, what ran and the conflicts. */
  function reload(text: string): { cell: string | undefined; ran: string[]; conflicts: unknown[] } {
    const { session, client, kernel, pin } = setup(NOTEBOOK); // without a file, so nothing is ever saved
    pin("c2", "b.svg");
    session.reload(text);
    return {
      cell: session.text().split("\n\n").find((part) => part.includes("b = ")),
      ran: kernel.ran.map(({ code }) => code),
      conflicts: client.got.flatMap((m) => (m.type === "conflict" ? [[m.cellId, m.message]] : [])),
    };
  }

  test.each([
    ["another cell's source", NOTEBOOK.replace("a = 1", "a = 10"), '# %% pin="b.svg" hide\nb = 2', ["a = 10\n"]],
    ["that cell's source", NOTEBOOK.replace("b = 2", "b = 20"), '# %% pin="b.svg" hide\nb = 20', ["b = 20\n"]],
    ["nothing", NOTEBOOK, '# %% pin="b.svg" hide\nb = 2', []],
    ["its pin, to the same", NOTEBOOK.replace("hide", 'pin="b.svg" hide'), '# %% pin="b.svg" hide\nb = 2', ["b = 2\n"]],
  ])("that changed %s", (_, text, cell, ran) => {
    expect(reload(text)).toEqual({ cell, ran, conflicts: [] });
  });

  test.each([
    ["its pin", NOTEBOOK.replace("hide", "pin=c.svg hide"), "# %% pin=c.svg hide\nb = 2", ["b = 2\n"]],
    ["another attribute", NOTEBOOK.replace(" hide", ""), "# %%\nb = 2", []],
    ["its marker so that it can't be read", NOTEBOOK.replace("hide", "pin="), "# %% pin=\nb = 2", []],
  ])("unless that changed %s", (_, text, cell, ran) => {
    expect(reload(text)).toEqual({ cell, ran, conflicts: [["c2", CHANGED]] });
  });

  test("in a cell that was removed", () => {
    const { cell, ran, conflicts } = reload("# %%\na = 1\n\n# %%\nc = 3\n");
    expect({ cell, ran }).toEqual({ cell: '# %% pin="b.svg" hide\nb = 2', ran: [] });
    expect(conflicts).toEqual([["c2", expect.stringContaining("was removed from the file")]]);
  });

  test("and the source that was edited with it", () => {
    const { session, pin, edit } = setup(NOTEBOOK);
    pin("c2", "b.svg");
    edit("c2", "b = 3\n");
    session.reload(NOTEBOOK.replace("a = 1", "a = 10"));
    expect(session.text()).toBe('# %%\na = 10\n\n# %% pin="b.svg" hide\nb = 3\n\n# %%\nc = 3\n');
  });

  test("and one that nobody changed here is not saved again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-pins-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "demo.nb.py");
    const spaced = "# %%   pin='a.svg'\na = 1\n# %%\nb = 2\n"; // a save would change the spacing
    writeFileSync(path, "# %%\na = 1\n");
    const { session } = setup("# %%\na = 1\n");
    session.follow(new NotebookFile(path));
    writeFileSync(path, spaced);
    await session.checkFile();
    expect(session.cellIds()).toHaveLength(2);
    await session.close();
    expect(readFileSync(path, "utf8")).toBe(spaced);
  });
});

describe("the state of a pin", () => {
  const PINNED = "# %% pin=a.svg\na\n\n# %% pin=b.svg\nb\n\n# %%\nc\n";

  test("is stale and synced again", () => {
    const { session, client, kernel, edit, pin, run } = setup(PINNED);
    run("c3");
    expect(told(client)).toBeUndefined();
    run("c1");
    expect(told(client)).toBe("c1 synced");
    run("c2", { pin_error: "No figure." });
    expect(told(client)).toBe("c1 synced, c2 stale");
    client.clear();
    run("c2");
    expect(told(client)).toBe("c1 synced, c2 synced");
    const types = late(session).map((m) => m.type).slice(-2);
    expect(types).toEqual(["freshness", "pins"]); // the last before `joined`

    client.clear();
    edit("c1", "a2");
    expect(told(client)).toBe("c1 stale, c2 synced");
    client.clear();
    run("c1", { status: "error" });
    run("c1", { status: "interrupted" });
    run("c1", { pin_error: "No figure." });
    expect(client.got.filter(isPins)).toEqual([]); // it stays stale
    run("c1");
    expect(told(client)).toBe("c1 synced, c2 synced");
    run("c1", { status: "error" });
    expect(told(client)).toBe("c1 stale, c2 synced");

    edit("c2", "b2");
    client.clear();
    session.apply(client, { type: "run", cellIds: ["c2"] });
    expect(client.got.filter(isPins)).toEqual([]); // its file is not written yet
    kernel.end();
    expect(told(client)).toBe("c1 stale, c2 synced");

    pin("c2", null);
    expect(told(client)).toBe("c1 stale");
    session.apply(client, { type: "delete", cellId: "c1" });
    expect(told(client)).toBe("");
  });

  test("that is synced stays so while its fresh cell runs again", () => {
    const { session, client, kernel, run } = setup(PINNED);
    run("c1");
    expect(told(client)).toBe("c1 synced");
    client.clear();
    session.apply(client, { type: "run", cellIds: ["c1"] });
    expect(client.got.filter(isPins)).toEqual([]);
    kernel.end();
    expect(client.got.filter(isPins)).toEqual([]);
  });

  test("that is synced goes stale with the files its cell read, and stays so until a run has written it again", () => {
    const { session, client, kernel, run } = setup(PINNED);
    const dir = mkdtempSync(join(tmpdir(), "nb-pins-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const data = join(dir, "data.csv");
    writeFileSync(data, "old");
    run("c1", { reads: [data] });
    expect(told(client)).toBe("c1 synced");
    writeFileSync(data, "new, and longer");
    run("c3"); // checks the files that cells read
    expect(told(client)).toBe("c1 stale");
    client.clear();
    session.apply(client, { type: "run", cellIds: ["c1"] });
    expect(client.got.filter(isPins)).toEqual([]);
    kernel.end();
    expect(told(client)).toBe("c1 synced");
  });

  test("is stale for a cell whose file another cell wrote", () => {
    const { client, run } = setup("# %% pin=a.svg\na\n\n# %% pin=./a.svg\nb\n");
    run("c1");
    expect(told(client)).toBe("c1 synced, c2 stale");
    run("c2");
    expect(told(client)).toBe("c1 stale, c2 synced");
  });

  test("outlives the session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-pins-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "nb.db");
    /** The state of every pin that has been tried, as SQLite has it. */
    const rows = (): unknown[] => {
      const db = openDb(path);
      const all = db.query("SELECT path, notebook, last_written > 0 AS written, status, message FROM pins ORDER BY path").all();
      db.close();
      return all;
    };
    const a = { path: "a.svg", notebook: "demo.nb.py", written: 1, status: "written", message: null };
    const b = { ...a, path: "b.svg", written: null, status: "failed", message: "No figure." };

    const first = setup(PINNED, openDb(path));
    first.run("c1");
    first.run("c2", { pin_error: "No figure." });
    await first.session.close();
    expect(rows()).toEqual([a, b]);

    const second = setup(PINNED, openDb(path));
    expect(told(second.client)).toBe("c1 synced, c2 stale");
    second.run("c1", { pin_error: "No figure." });
    second.run("c2");
    await second.session.close();
    expect(rows()).toEqual([{ ...a, status: "failed", message: "No figure." }, { ...b, written: 1, status: "written", message: null }]);

    const third = setup(PINNED, openDb(path));
    expect(told(third.client)).toBe("c1 stale, c2 synced");
    third.session.apply(third.client, { type: "run", cellIds: ["c2"] });
    await third.session.close(); // before the run ends
    expect(rows()[1]).toEqual({ ...b, written: 1, status: "pending", message: null });
    expect(told(setup(PINNED, openDb(path)).client)).toBe("c1 stale, c2 stale");
  });

  test("that can't be recorded doesn't end the run", () => {
    const db = openDb(":memory:");
    db.run("CREATE TRIGGER full BEFORE INSERT ON pins BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    const { client, run } = setup(PINNED, db);
    run("c1");
    expect(client.got).toContainEqual({
      type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [],
      unrecorded: "The cell's run was not fully recorded: disk is full. Fix this, then run the cell again to record it.",
    });
    expect(told(client)).toBe("c1 synced");
  });
});
