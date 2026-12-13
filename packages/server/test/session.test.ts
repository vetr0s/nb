import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION, type ClientOp, type KernelState, type ServerBroadcast } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { KERNEL_PATH, KernelProcess } from "../src/kernel/process.ts";
import { cellHash, Session } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const python = process.env.NB_TEST_PYTHON ?? "python3";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const NOTEBOOK = "# %%\nx = 1\n\n# %% [md]\n# Notes\n\n# %%\nprint(x)\n";

function setup(text = NOTEBOOK, db: Database = openDb(":memory:"), interpreter = python, kernelPath = KERNEL_PATH): { session: Session; a: FakeClient; b: FakeClient; kernel: KernelProcess; db: Database } {
  const cwd = mkdtempSync(join(tmpdir(), "nb-session-"));
  const kernel = new KernelProcess({ python: interpreter, cwd, kernelPath, env: { NB_BLOB_DIR: join(cwd, "blobs") } });
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  cleanups.push(() => kernel.shutdown());
  const session = new Session({ project: cwd, path: "demo.nb.py", text, kernel, db });
  const a = new FakeClient();
  const b = new FakeClient();
  session.join(a);
  session.join(b);
  return { session, a, b, kernel, db };
}

const finished = (cellId: string) => (m: ServerBroadcast) => m.type === "runFinished" && m.cellId === cellId;
const kernelIs = (state: KernelState) => (m: ServerBroadcast) => m.type === "kernel" && m.state === state;

describe("Session with two clients", () => {
  test("each client gets a snapshot and the kernel state on join", () => {
    const { a, b } = setup();
    for (const client of [a, b]) {
      expect(client.got[0]).toEqual({
        type: "snapshot",
        protocol: PROTOCOL_VERSION,
        path: "demo.nb.py",
        cells: [
          { id: "c1", kind: "code", source: "x = 1\n", attrs: [] },
          { id: "c2", kind: "md", source: "Notes\n", attrs: [] },
          { id: "c3", kind: "code", source: "print(x)\n", attrs: [] },
        ],
        version: 0,
      });
      expect(client.got[1]).toEqual({ type: "kernel", state: "idle" });
    }
  });

  test("an edit from one client is broadcast to both, and the last edit wins", () => {
    const { session, a, b } = setup();
    a.clear();
    b.clear();
    session.apply(a, { type: "edit", cellId: "c1", source: "x = 2\n", version: 0 });
    session.apply(b, { type: "edit", cellId: "c1", source: "x = 3\n", version: 0 });
    const edits: ServerBroadcast[] = [
      { type: "cellEdited", cellId: "c1", source: "x = 2\n" },
      { type: "cellEdited", cellId: "c1", source: "x = 3\n" },
    ];
    expect(a.got).toEqual(edits);
    expect(b.got).toEqual(edits);
    expect(session.text()).toBe("# %%\nx = 3\n\n# %% [md]\n# Notes\n\n# %%\nprint(x)\n");
  });

  test("a keystroke hashes only the cell it changes (#100)", () => {
    const { session, a } = setup();
    session.apply(a, { type: "edit", cellId: "c1", source: "x = 2\n", version: 0 }); // the first op hashes every cell
    const update = spyOn(Hash.prototype, "update");
    cleanups.push(() => update.mockRestore());
    session.apply(a, { type: "edit", cellId: "c1", source: "x = 3\n", version: 0 });
    session.apply(a, { type: "move", cellId: "c3", after: null });
    expect(update.mock.calls.map(([text]) => text)).toEqual(["code\n\nx = 3"]);
  });

  test("insert, move and delete change the document for everyone", () => {
    const { session, a, b } = setup();
    b.clear();
    session.apply(a, { type: "insert", after: null, kind: "code", source: "import os\n" });
    session.apply(a, { type: "move", cellId: "c3", after: "c4" });
    session.apply(b, { type: "delete", cellId: "c2" });
    expect(b.got).toEqual([
      { type: "cellInserted", after: null, cell: { id: "c4", kind: "code", source: "import os\n", attrs: [] } },
      { type: "cellMoved", cellId: "c3", after: "c4" },
      { type: "cellDeleted", cellId: "c2" },
    ]);
    expect(session.cellIds()).toEqual(["c4", "c3", "c1"]);
    expect(session.text()).toBe("# %%\nimport os\n\n# %%\nprint(x)\n\n# %%\nx = 1\n");
  });

  test("a refused op is answered to its sender only, with what to do", () => {
    const { session, a, b } = setup();
    a.clear();
    b.clear();
    const bad: ClientOp[] = [
      { type: "edit", cellId: "c99", source: "", version: 0 },
      { type: "move", cellId: "c1", after: "c1" },
      { type: "run", cellIds: ["c2"] },
      { type: "insert", after: "c99", kind: "code", source: "" },
    ];
    for (const op of bad) session.apply(a, op);
    expect(a.types()).toEqual(["rejected", "rejected", "rejected", "rejected"]);
    expect(a.got.map((m) => (m.type === "rejected" ? m.message : ""))).toEqual([
      expect.stringContaining("Reload the notebook"),
      expect.stringContaining("can't be moved after itself"),
      expect.stringContaining("Run code cells only"),
      expect.stringContaining("Reload the notebook"),
    ]);
    expect(b.got).toEqual([]);
  });

  test("a run is broadcast to both clients and recorded in the database", async () => {
    const { session, a, b, db } = setup();
    a.clear();
    b.clear();
    const done = b.next(finished("c3"));
    session.apply(a, { type: "run", cellIds: ["c1", "c3"] });
    await done;
    for (const client of [a, b]) {
      const yours = client === a ? { yours: true as const } : {}; // only the client that asked
      expect(client.got.filter((m) => m.type !== "vars")).toEqual([
        { type: "kernel", state: "busy" },
        { type: "runStarted", cellId: "c1", seq: 1, source: "x = 1\n", ...yours },
        { type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [] },
        { type: "runStarted", cellId: "c3", seq: 2, source: "print(x)\n", ...yours },
        { type: "output", cellId: "c3", seq: 2, output: { kind: "stream", name: "stdout", text: "1\n" } },
        { type: "runFinished", cellId: "c3", seq: 2, status: "ok", reads: [] },
        { type: "kernel", state: "idle" },
      ]);
    }
    expect(a.got).toContainEqual({ type: "vars", cellId: "c1", vars: [{ name: "x", type: "int", summary: "1" }] });
    expect(db.query("SELECT seq, notebook, status FROM runs ORDER BY seq").all()).toEqual([
      { seq: 1, notebook: "demo.nb.py", status: "ok" },
      { seq: 2, notebook: "demo.nb.py", status: "ok" },
    ]);
    expect(db.query("SELECT run, idx, kind, name, text FROM outputs ORDER BY idx").all()).toEqual([
      { run: 2, idx: 0, kind: "stream", name: "stdout", text: "1\n" },
    ]);
  });

  test("a cell retyped after its old one was deleted gets the vars it assigns", async () => {
    const { session, a } = setup("# %%\nx = 1\n");
    session.apply(a, { type: "run", cellIds: ["c1"] });
    await a.next(finished("c1"));
    session.apply(a, { type: "delete", cellId: "c1" });
    session.apply(a, { type: "insert", after: null, kind: "code", source: "x = 1\n" });
    a.clear();
    session.apply(a, { type: "run", cellIds: ["c2"] });
    await a.next(finished("c2"));
    expect(a.got).toContainEqual({ type: "vars", cellId: "c2", vars: [{ name: "x", type: "int", summary: "1" }] });
  });

  test("a client that joins late sees the latest run of each cell (#12)", async () => {
    const { session, a } = setup();
    const done = a.next(finished("c3"));
    session.apply(a, { type: "run", cellIds: ["c1", "c3"] });
    await done;
    const late = new FakeClient();
    session.join(late);
    expect(late.types()).toEqual([
      "snapshot",
      "kernel",
      "runStarted",
      "vars",
      "runFinished",
      "runStarted",
      "output",
      "runFinished",
      "joined",
    ]);
    // Running a cell again replaces its replayed run.
    const again = a.next(finished("c1"));
    session.apply(a, { type: "run", cellIds: ["c1"] });
    await again;
    const later = new FakeClient();
    session.join(later);
    expect(later.got.filter((m) => m.type === "runStarted")).toEqual([
      { type: "runStarted", cellId: "c1", seq: 3, source: "x = 1\n" },
      { type: "runStarted", cellId: "c3", seq: 2, source: "print(x)\n" },
    ]);
  });

  test("deleting a cell drops its queued run and its replay", async () => {
    const { session, a, b } = setup("# %%\nimport time\nprint('go')\ntime.sleep(0.3)\n\n# %%\nx = 1\n\n# %%\ny = 2\n");
    const started = a.next((m) => m.type === "output" && m.cellId === "c1");
    const lastDone = a.next(finished("c3"));
    // c2 runs once now, so it has a run to replay; then it is queued again.
    session.apply(a, { type: "run", cellIds: ["c2"] });
    await a.next(finished("c2"));
    session.apply(a, { type: "run", cellIds: ["c1", "c2", "c3"] });
    await started;
    session.apply(b, { type: "delete", cellId: "c2" });
    await lastDone;
    const startedCells = a.got.filter((m) => m.type === "runStarted").map((m) => (m.type === "runStarted" ? m.cellId : ""));
    expect(startedCells).toEqual(["c2", "c1", "c3"]); // the queued c2 never started
    const late = new FakeClient();
    session.join(late);
    expect(late.got.some((m) => "cellId" in m && m.cellId === "c2")).toBe(false);
    expect(late.got.filter((m) => m.type === "runStarted")).toEqual([
      { type: "runStarted", cellId: "c1", seq: 2, source: "import time\nprint('go')\ntime.sleep(0.3)\n" },
      { type: "runStarted", cellId: "c3", seq: 3, source: "y = 2\n" },
    ]);
  });

  test("interrupt stops the running cell, drops the queue and keeps state", async () => {
    const { session, a } = setup("# %%\nimport time\nprint('go')\nwhile True: time.sleep(0.01)\n\n# %%\ny = 1\n\n# %%\nx = 5\n");
    const started = a.next((m) => m.type === "output" && m.cellId === "c1");
    const interrupted = a.next(finished("c1"));
    session.apply(a, { type: "run", cellIds: ["c3"] });
    await a.next(finished("c3"));
    session.apply(a, { type: "run", cellIds: ["c1", "c2"] });
    await started;
    const idle = a.next((m) => m.type === "kernel" && m.state === "idle");
    session.apply(a, { type: "interrupt" });
    expect(await interrupted).toMatchObject({ status: "interrupted" });
    await idle;
    expect(a.got.some((m) => m.type === "runStarted" && m.cellId === "c2")).toBe(false);
    session.apply(a, { type: "edit", cellId: "c2", source: "print(x)\n", version: 0 });
    session.apply(a, { type: "run", cellIds: ["c2"] });
    const out = await a.next((m) => m.type === "output" && m.cellId === "c2");
    expect(out).toMatchObject({ output: { kind: "stream", text: "5\n" } });
  });

  test("restart ends the running cell and runs requested meanwhile wait for the new kernel (#65)", async () => {
    const { session, a, db } = setup("# %%\nprint('go')\nwhile True: pass\n\n# %%\nprint('fresh', 'x' in dir())\n");
    const started = a.next((m) => m.type === "output" && m.cellId === "c1");
    session.apply(a, { type: "run", cellIds: ["c1"] });
    await started;
    const ended = a.next(finished("c1"));
    session.apply(a, { type: "restart" });
    expect(await ended).toEqual({ type: "runFinished", cellId: "c1", seq: 1, status: "interrupted", reads: [] });
    session.apply(a, { type: "run", cellIds: ["c2"] }); // during the restart
    const out = await a.next((m) => m.type === "output" && m.cellId === "c2");
    expect(out).toMatchObject({ output: { kind: "stream", text: "fresh False\n" } });
    expect(a.got).toContainEqual({
      type: "kernel",
      state: "idle",
      message: "The kernel was restarted, so variables and imports from earlier runs are gone.",
    });
    expect(db.query("SELECT status FROM runs WHERE seq = 1").get()).toEqual({ status: "interrupted" });
  });

  test.each<[why: string, lose: (session: Session, a: FakeClient, kernel: KernelProcess) => void, state: KernelState]>([
    ["a restart", (session, a) => session.apply(a, { type: "restart" }), "idle"],
    ["a crash", (_session, _a, kernel) => process.kill(kernel.pid ?? 0, "SIGKILL"), "dead"],
  ])("outputs from a kernel lost to %s show order until their cells run again (#101)", async (_why, lose, state) => {
    const { session, a, kernel } = setup();
    const ran = a.next(finished("c3"));
    session.apply(a, { type: "run", cellIds: ["c1", "c3"] });
    await ran;
    a.clear();
    const lost = a.next(kernelIs(state));
    lose(session, a, kernel);
    await lost;
    const marks = (): ServerBroadcast[] => a.got.filter((m) => m.type === "freshness");
    expect(marks()).toEqual([{ type: "freshness", cells: [{ cellId: "c1", state: "order" }, { cellId: "c3", state: "order" }] }]);
    if (state === "dead") {
      const idle = a.next(kernelIs("idle"));
      session.apply(a, { type: "restart" });
      await idle;
    }
    const again = a.next(finished("c1"));
    session.apply(a, { type: "run", cellIds: ["c1"] });
    await again;
    expect(marks().slice(1)).toEqual([{ type: "freshness", cells: [{ cellId: "c1", state: "fresh" }] }]); // c3 ran before c1, so stays order
  });

  test("a restart that can't find Python goes from starting to dead, never idle, and can be retried (#82)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-python-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const removable = join(dir, "python");
    const install = (): void => writeFileSync(removable, `#!/bin/sh\nexec "${python}" "$@"\n`, { mode: 0o755 });
    install();
    const { session, a } = setup(NOTEBOOK, openDb(":memory:"), removable);
    const ran = a.next(finished("c1"));
    session.apply(a, { type: "run", cellIds: ["c1"] });
    await ran;
    rmSync(removable);
    a.clear();
    const dead = a.next(kernelIs("dead"));
    session.apply(a, { type: "restart" });
    session.apply(a, { type: "run", cellIds: ["c1"] }); // waits for a kernel that never comes
    await dead;
    await Bun.sleep(50); // a late idle would show
    const message = `Python was not found at ${removable}. Recreate the project's environment (.venv), then restart the kernel.`;
    expect(a.got).toEqual([
      { type: "kernel", state: "starting" },
      { type: "freshness", cells: [{ cellId: "c1", state: "order" }] }, // #101
      { type: "rejected", op: { type: "run", cellIds: ["c1"] }, message },
      { type: "kernel", state: "dead", message },
    ]);
    install();
    const idle = a.next(kernelIs("idle"));
    session.apply(a, { type: "restart" });
    await idle;
    const again = a.next(finished("c1"));
    session.apply(a, { type: "run", cellIds: ["c1"] });
    expect(await again).toMatchObject({ status: "ok" });
  });

  test("a restart that throws is reported as dead with what to do, and can be retried (#81)", async () => {
    const { session, a, kernel } = setup();
    const restart = kernel.restart.bind(kernel);
    kernel.restart = () => Promise.reject(new Error("no more processes"));
    a.clear();
    const dead = a.next(kernelIs("dead"));
    session.apply(a, { type: "restart" });
    await dead;
    expect(a.got).toEqual([
      { type: "kernel", state: "starting" },
      { type: "kernel", state: "dead", message: "The kernel restart failed: no more processes. Fix this, then restart the kernel." },
    ]);
    kernel.restart = restart;
    const idle = a.next(kernelIs("idle"));
    session.apply(a, { type: "restart" });
    await idle;
  });

  test("a restart whose running cell can't be recorded still replaces the kernel, and says so (#81)", async () => {
    const { session, a, kernel, db } = setup("# %%\nprint('go')\nwhile True: pass\n\n# %%\ny = 1\n");
    const newline = a.next((m) => m.type === "output" && m.output.kind === "stream" && m.output.text.endsWith("\n"));
    session.apply(a, { type: "run", cellIds: ["c1"] });
    await newline; // the cell's last output
    const oldPid = kernel.pid ?? 0;
    db.run("CREATE TRIGGER full BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    a.clear();
    const idle = a.next(kernelIs("idle"));
    session.apply(a, { type: "restart" });
    await idle;
    expect(() => process.kill(oldPid, 0)).toThrow();
    expect(kernel.pid).not.toBe(oldPid);
    await Bun.sleep(50); // a second idle would show
    expect(a.got).toEqual([
      { type: "kernel", state: "starting" },
      {
        type: "runFinished",
        cellId: "c1",
        seq: 1,
        status: "interrupted",
        reads: [],
        unrecorded: "The end of the stopped cell's run could not be recorded: disk is full. Fix this before you run cells.",
      },
      { type: "freshness", cells: [{ cellId: "c1", state: "order" }] }, // #101
      { type: "kernel", state: "idle", message: expect.stringMatching(/was restarted.*disk is full\. Fix this/) },
    ]);
    db.run("DROP TRIGGER full");
    const ran = a.next(finished("c2"));
    session.apply(a, { type: "run", cellIds: ["c2"] });
    expect(await ran).toMatchObject({ status: "ok" });
  });

  test("a done from the old process changes nothing after a restart that failed twice over (#81)", async () => {
    const { session, a, kernel, db } = setup("# %%\nimport time\nprint('go')\ntime.sleep(0.3)\n");
    const started = a.next((m) => m.type === "output");
    session.apply(a, { type: "run", cellIds: ["c1"] });
    await started;
    const done = new Promise<void>((resolve) => kernel.onMessage((m) => m.type === "done" && resolve()));
    db.run("CREATE TRIGGER full BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    kernel.restart = () => Promise.reject(new Error("no more processes"));
    const dead = a.next(kernelIs("dead"));
    session.apply(a, { type: "restart" });
    expect(await dead).toMatchObject({ message: expect.stringMatching(/no more processes.*disk is full/) });
    db.run("DROP TRIGGER full");
    a.clear();
    await done;
    expect(a.got).toEqual([]);
  });

  test("a queued run that can't start after a good restart leaves the kernel idle, not dead (#81)", async () => {
    const { session, a, db } = setup();
    db.run("CREATE TRIGGER full BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    a.clear();
    const refused = a.next((m) => m.type === "kernel" && m.message?.includes("disk is full") === true);
    session.apply(a, { type: "restart" });
    session.apply(a, { type: "run", cellIds: ["c1", "c3"] }); // wait for the new kernel
    await refused;
    const message = "The code was not run, because its run could not be recorded: disk is full. Fix this, then run it again.";
    expect(a.got).toEqual([
      { type: "kernel", state: "starting" },
      { type: "kernel", state: "idle", message: "The kernel was restarted, so variables and imports from earlier runs are gone." },
      { type: "rejected", op: { type: "run", cellIds: ["c1", "c3"] }, message },
      { type: "kernel", state: "idle", message },
    ]);
    db.run("DROP TRIGGER full");
    a.clear();
    const idle = a.next(kernelIs("idle"));
    session.apply(a, { type: "run", cellIds: ["c1"] });
    await idle;
    expect(a.got).toContainEqual(expect.objectContaining({ type: "runFinished", cellId: "c1", status: "ok" }));
    expect(a.got.some((m) => m.type === "runStarted" && m.cellId === "c3")).toBe(false); // dropped, not left queued
  });

  const BUSY = "# %%\nprint('go')\nwhile True: pass\n";
  test.each<[why: string, drop: (session: Session, b: FakeClient, kernel: KernelProcess) => void, message: string]>([
    ["an interrupt", (session, b) => session.apply(b, { type: "interrupt" }), "interrupted first"],
    ["a restart", (session, b) => session.apply(b, { type: "restart" }), "restarted first"],
    ["a kernel crash", (_session, _b, kernel) => process.kill(kernel.pid ?? 0, "SIGKILL"), "Restart the kernel"],
    ["deleting the cell", (session, b) => session.apply(b, { type: "delete", cellId: "c2" }), "deleted first"],
    ["removing the cell from the file", (session) => session.reload(BUSY), "deleted first"],
    ["changing the cell in the file", (session) => session.reload(`${BUSY}\n# %%\nx = 2\n`), "changed in the file first"],
  ])("a queued run dropped by %s is reported to the client that asked for it only", async (_why, drop, message) => {
    const { session, a, b, kernel } = setup(`${BUSY}\n# %%\nx = 1\n`);
    const started = b.next((m) => m.type === "output");
    session.apply(b, { type: "run", cellIds: ["c1"] });
    await started;
    session.apply(a, { type: "run", cellIds: ["c2"] });
    const told = a.next((m) => m.type === "rejected");
    drop(session, b, kernel);
    expect(await told).toEqual({ type: "rejected", op: { type: "run", cellIds: ["c2"] }, message: expect.stringContaining(message) });
    expect(b.types()).not.toContain("rejected");
  });

  test.each([
    ["fails", "1 / 0", "error"],
    ["raises KeyboardInterrupt itself", "raise KeyboardInterrupt", "interrupted"], // no interrupt op drops the queue here
  ])("a cell that %s drops the rest of its run's cells, as `nb run` stops there, and later runs go on", async (_why, code, status) => {
    const { session, a, b } = setup(`# %%\nx = 1\n\n# %%\n${code}\n\n# %%\ny = 2\n\n# %%\nprint(x)\n`);
    const idle = a.next(kernelIs("idle"));
    session.apply(a, { type: "run", cellIds: ["c1", "c2", "c3"] });
    session.apply(a, { type: "run", cellIds: ["c4"] });
    await idle;
    expect(a.got.flatMap((m) => (m.type === "runFinished" ? [[m.cellId, m.status]] : []))).toEqual([["c1", "ok"], ["c2", status], ["c4", "ok"]]);
    expect(a.got).toContainEqual({ type: "rejected", op: { type: "run", cellIds: ["c3"] }, message: expect.stringContaining("failed") });
    expect(b.types()).not.toContain("rejected");
  });

  test("cancel ends the runs its sender or nobody asked for, and spares those of other clients", async () => {
    const wait = "import os, time\nprint('go')\nwhile not os.path.exists('go'): time.sleep(0.01)\n";
    const rest = "\n# %%\ny = 2\n\n# %%\nopen('go', 'w').close()\n";
    const { session, a, b } = setup(`# %%\n${wait}\n# %%\nx = 1\n${rest}`);
    const started = (): string[] => b.got.flatMap((m) => (m.type === "runStarted" ? [m.cellId] : []));
    const going = b.next((m) => m.type === "output");
    session.apply(b, { type: "run", cellIds: ["c1"] });
    await going;
    session.apply(a, { type: "run", cellIds: ["c3"] });
    session.reload(`# %%\n${wait}\n# %%\nx = 10\n${rest}`); // queues a re-run of c2
    session.apply(b, { type: "run", cellIds: ["c4"] });
    session.apply(a, { type: "cancel" });
    expect(a.got.at(-1)).toEqual({ type: "rejected", op: { type: "run", cellIds: ["c3"] }, message: expect.stringContaining("cancelled first") });
    await Bun.sleep(100); // an interrupt would show
    expect(b.types()).not.toContain("runFinished");

    const ended = b.next(finished("c4"));
    session.apply(b, { type: "cancel" }); // its own: c1 runs, c4 waits
    session.apply(b, { type: "run", cellIds: ["c4"] });
    await ended;
    expect(b.got).toContainEqual(expect.objectContaining({ type: "runFinished", cellId: "c1", status: "interrupted" }));
    expect(started()).toEqual(["c1", "c4"]);

    // Anyone can end a re-run after an outside save.
    const looping = b.next((m) => m.type === "output" && m.cellId === "c2");
    session.reload(`# %%\n${wait}\n# %%\nprint('loop')\nwhile True: pass\n${rest}`);
    await looping;
    const stopped = b.next(finished("c2"));
    session.apply(a, { type: "cancel" });
    expect(await stopped).toMatchObject({ status: "interrupted" });
  });

  describe("an interrupt before the cell's code runs", () => {
    const until = async (condition: () => boolean): Promise<void> => {
      while (!condition()) await Bun.sleep(5);
    };

    /**
     * A session whose kernel runs `prefix` before kernel.py. c1 is endless, c2 takes a moment
     * and c3 makes the file `mark`, as `prefix` can do. `marked` says if it exists.
     */
    function slow(prefix: string) {
      const dir = mkdtempSync(join(tmpdir(), "nb-slow-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const kernelPath = join(dir, "kernel.py");
      const mark = join(dir, "mark");
      const text = `# %%\nwhile True: pass\n\n# %%\nimport time\ntime.sleep(0.2)\n\n# %%\nopen(${JSON.stringify(mark)}, "w").close()\n`;
      writeFileSync(kernelPath, `import json, os, time\nmark = ${JSON.stringify(mark)}\n${prefix}\n${readFileSync(KERNEL_PATH, "utf8")}`);
      return { ...setup(text, openDb(":memory:"), python, kernelPath), marked: () => existsSync(mark) };
    }

    /** The cell that was just run ends as interrupted, and c2 then runs in the same process. */
    async function expectInterrupted({ session, a, kernel, db }: ReturnType<typeof slow>, op: ClientOp, cellId: string): Promise<void> {
      const pid = kernel.pid;
      const ended = a.next(finished(cellId));
      session.apply(a, op);
      expect(await ended).toMatchObject({ status: "interrupted" });
      const next = a.next(kernelIs("idle"));
      session.apply(a, { type: "run", cellIds: ["c2"] });
      await next;
      expect(db.query("SELECT status FROM runs ORDER BY seq").values()).toEqual([["interrupted"], ["ok"]]);
      expect(kernel.pid).toBe(pid);
      expect(a.got.some((m) => m.type === "output" && m.output.kind === "error" && m.output.ename === "KernelDied")).toBe(false);
      expect(a.got.some(kernelIs("dead"))).toBe(false);
    }

    const DELAYED = "time.sleep(0.3)";
    // The kernel is ready, but takes a while to start the cell it was sent.
    const READS_SLOWLY = `
loads = json.loads
def load_slowly(line):
    open(mark, "w").close()
    time.sleep(0.3)
    return loads(line)
json.loads = load_slowly`;

    describe.each([
      ["an endless cell", "c1"],
      ["a cell that only makes a file", "c3"],
    ])("of %s", (_what, cellId) => {
      test.each(["interrupt", "cancel"] as const)("%s while Python starts ends the run without its code, and keeps the kernel", async (type) => {
        const slowly = slow(DELAYED);
        slowly.session.apply(slowly.a, { type: "run", cellIds: [cellId] });
        expect(slowly.a.got.at(-1)).toMatchObject({ type: "runStarted", cellId });
        await expectInterrupted(slowly, { type }, cellId);
        expect(slowly.marked()).toBe(false);
      });

      test.each(["interrupt", "cancel"] as const)("%s right after a restart ends the run without its code, and keeps the new kernel", async (type) => {
        const slowly = slow(DELAYED);
        const { session, a, kernel } = slowly;
        await until(() => kernel.ready);
        const started = a.next((m) => m.type === "runStarted");
        session.apply(a, { type: "restart" });
        session.apply(a, { type: "run", cellIds: [cellId] }); // waits for the new kernel
        await started;
        expect(kernel.ready).toBe(false); // only the old process was
        await expectInterrupted(slowly, { type }, cellId);
        expect(slowly.marked()).toBe(false);
      });
    });

    test.each(["interrupt", "cancel"] as const)("%s once the kernel has the code, but before it starts, isn't lost", async (type) => {
      const slowly = slow(READS_SLOWLY);
      slowly.session.apply(slowly.a, { type: "run", cellIds: ["c1"] });
      await until(slowly.marked);
      await expectInterrupted(slowly, { type }, "c1");
    });

    test("cancel while Python starts lets another client's queued run go on", async () => {
      const { session, a, b, marked } = slow(DELAYED);
      const next = b.next(finished("c3"));
      session.apply(a, { type: "run", cellIds: ["c1"] });
      session.apply(b, { type: "run", cellIds: ["c3"] });
      session.apply(a, { type: "cancel" });
      expect(await next).toMatchObject({ status: "ok" });
      expect(marked()).toBe(true);
    });

    test("an interrupt ends a run that waits for a hung Python, and a restart replaces that", async () => {
      const { session, a, kernel, marked } = slow("if not os.path.exists(mark):\n    open(mark, 'w').close()\n    time.sleep(600)");
      const hung = kernel.pid ?? 0;
      session.apply(a, { type: "run", cellIds: ["c1"] });
      await until(marked);
      session.apply(a, { type: "interrupt" });
      expect(a.got.slice(-2)).toEqual([
        { type: "runFinished", cellId: "c1", seq: 1, status: "interrupted", reads: [] },
        { type: "kernel", state: "idle" },
      ]);
      const ended = a.next(finished("c1"));
      const next = a.next(finished("c2"));
      session.apply(a, { type: "run", cellIds: ["c1"] });
      session.apply(a, { type: "restart" });
      session.apply(a, { type: "run", cellIds: ["c2"] });
      expect(await ended).toMatchObject({ seq: 2, status: "interrupted" });
      expect(await next).toMatchObject({ status: "ok" });
      expect(() => process.kill(hung, 0)).toThrow();
      expect(a.got.some(kernelIs("dead"))).toBe(false);
    });

    test("a restart drops the interrupt held for the run it ends", async () => {
      const { session, a, marked } = slow(READS_SLOWLY);
      session.apply(a, { type: "run", cellIds: ["c1"] });
      await until(marked);
      session.apply(a, { type: "interrupt" });
      expect(a.types()).not.toContain("runFinished"); // it is held
      const ended = a.next(finished("c1"));
      const next = a.next(finished("c2"));
      session.apply(a, { type: "restart" });
      session.apply(a, { type: "run", cellIds: ["c2"] });
      expect(await ended).toMatchObject({ status: "interrupted" });
      expect(await next).toMatchObject({ status: "ok" });
      expect(a.got.some(kernelIs("dead"))).toBe(false);
    });
  });

  test("a kernel that dies mid-run ends the run with an error and refuses new runs", async () => {
    const { session, a, b } = setup("# %%\nimport os\nos._exit(3)\n");
    const ended = b.next(finished("c1"));
    session.apply(a, { type: "run", cellIds: ["c1"] });
    expect(await ended).toEqual({ type: "runFinished", cellId: "c1", seq: 1, status: "error", reads: [] });
    expect(b.got).toContainEqual(expect.objectContaining({ type: "kernel", state: "dead" }));
    expect(b.got).toContainEqual(expect.objectContaining({ type: "output", output: expect.objectContaining({ ename: "KernelDied" }) }));
    a.clear();
    session.apply(a, { type: "run", cellIds: ["c1"] });
    expect(a.got).toEqual([expect.objectContaining({ type: "rejected", message: expect.stringMatching(/stopped unexpectedly.*Restart the kernel/) })]);
  });

  describe("scratch code", () => {
    test("runs with the cells' variables, and is no cell", async () => {
      const { session, a, b, db } = setup();
      const ran = b.next(finished("c1"));
      session.apply(a, { type: "run", cellIds: ["c1"] });
      await ran;
      const [ids, text] = [session.cellIds(), session.text()];
      a.clear();
      b.clear();
      const before = Date.now();
      const idle = b.next(kernelIs("idle"));
      session.apply(a, { type: "scratch", source: "x + 1\n" });
      const after = Date.now();
      await idle;
      for (const client of [a, b]) {
        expect(client.got.filter((m) => m.type !== "vars")).toEqual([
          { type: "scratch", entries: [{ id: "c4", source: "x + 1\n", at: expect.any(Number) }] },
          { type: "kernel", state: "busy" },
          { type: "runStarted", cellId: "c4", seq: 2, source: "x + 1\n", ...(client === a ? { yours: true } : {}) },
          { type: "output", cellId: "c4", seq: 2, output: { kind: "result", data: [{ mime: "text/plain", text: "2" }] } },
          { type: "runFinished", cellId: "c4", seq: 2, status: "ok", reads: [] },
          { type: "kernel", state: "idle" },
        ]);
      }
      const at = a.got.flatMap((m) => (m.type === "scratch" ? m.entries.map((entry) => entry.at) : []))[0];
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(after);
      expect(session.cellIds()).toEqual(ids);
      expect(session.text()).toBe(text);
      // As a cell's run, so the history of a promoted entry can find it.
      expect(db.query("SELECT cell_hash FROM runs WHERE seq = 2").get()).toEqual({ cell_hash: cellHash({ kind: "code", source: "x + 1\n", attrs: [] }) });
    });

    test("waits for the runs already queued", async () => {
      const { session, a } = setup();
      const done = a.next(finished("c4"));
      session.apply(a, { type: "run", cellIds: ["c1", "c3"] });
      session.apply(a, { type: "scratch", source: "x\n" });
      await done;
      expect(a.got.flatMap((m) => (m.type === "runStarted" ? [m.cellId] : []))).toEqual(["c1", "c3", "c4"]);
    });

    test("that fails drops none of the code queued after it, as no `run` op asked for both", async () => {
      const { session, a } = setup();
      const idle = a.next(kernelIs("idle"));
      session.apply(a, { type: "scratch", source: "1 / 0\n" });
      session.apply(a, { type: "scratch", source: "print(1)\n" });
      await idle;
      expect(a.got.flatMap((m) => (m.type === "runFinished" ? [[m.cellId, m.status]] : []))).toEqual([["c4", "error"], ["c5", "ok"]]);
      expect(a.types()).not.toContain("rejected");
    });

    test("a client that joins late gets the scratch entries, also after a restart and an outside edit", async () => {
      const { session, a } = setup();
      const early = new FakeClient();
      session.join(early);
      expect(early.types()).not.toContain("scratch");

      const done = a.next(finished("c5"));
      session.apply(a, { type: "scratch", source: "y = 1\n" });
      session.apply(a, { type: "scratch", source: "y + 1\n" });
      await done;
      session.reload(NOTEBOOK.replace("print(x)", "print(x + 1)"));
      const idle = a.next(kernelIs("idle"));
      session.apply(a, { type: "restart" });
      await idle;

      const late = new FakeClient();
      session.join(late);
      expect(late.got.slice(-2)).toEqual([
        {
          type: "scratch",
          entries: [
            { id: "c4", source: "y = 1\n", at: expect.any(Number) },
            { id: "c5", source: "y + 1\n", at: expect.any(Number) },
          ],
        },
        { type: "joined" },
      ]);
      expect(late.got.filter((m) => "cellId" in m && ["c4", "c5"].includes(m.cellId))).toEqual([]);
    });

    test("a new entry is sent without those before it", () => {
      const { session, a, b } = setup();
      for (const source of ["y = 1\n", "y + 1\n"]) session.apply(a, { type: "scratch", source });
      for (const client of [a, b]) {
        const sent = client.got.flatMap((m) => (m.type === "scratch" ? [m.entries.map((entry) => entry.source)] : []));
        expect(sent).toEqual([["y = 1\n"], ["y + 1\n"]]);
      }
    });

    test.each<[why: string, op: ClientOp, message: string]>([
      ["an interrupt", { type: "interrupt" }, "The code was not run, because the notebook was interrupted first. Run it again."],
      ["a cancel", { type: "cancel" }, "The code was not run, because it was cancelled first. Run it again if you need it."],
      ["a restart", { type: "restart" }, "The code was not run, because the kernel was restarted first. Run it again."],
    ])("that %s drops from the queue leaves no entry, and its sender is told without talk of a cell", async (_why, op, message) => {
      const { session, a, b } = setup();
      const going = a.next((m) => m.type === "output");
      session.apply(a, { type: "scratch", source: "print('go')\nwhile True: pass\n" });
      session.apply(a, { type: "scratch", source: "x = 2\n" });
      await going;
      const idle = a.next(kernelIs("idle"));
      session.apply(a, op);
      expect(a.got).toContainEqual({ type: "rejected", op: { type: "run", cellIds: ["c5"] }, message });
      expect(b.types()).not.toContain("rejected");
      const removed = (client: FakeClient): string[] => client.got.flatMap((m) => (m.type === "scratchRemoved" ? [m.entryId] : []));
      expect([removed(a), removed(b)]).toEqual([["c5"], ["c5"]]);
      await idle;
      const late = new FakeClient();
      session.join(late);
      expect(late.got).toContainEqual({ type: "scratch", entries: [expect.objectContaining({ id: "c4" })] }); // it ran
    });

    test("a dead kernel refuses scratch code", async () => {
      const { session, a } = setup("# %%\nimport os\nos._exit(3)\n");
      const dead = a.next(kernelIs("dead"));
      session.apply(a, { type: "run", cellIds: ["c1"] });
      await dead;
      a.clear();
      const ops: ClientOp[] = [{ type: "run", cellIds: ["c1"] }, { type: "scratch", source: "1\n" }];
      for (const op of ops) session.apply(a, op);
      const message = expect.stringMatching(/stopped unexpectedly.*Restart the kernel/);
      expect(a.got).toEqual(ops.map((op) => ({ type: "rejected", op, message })));
      const late = new FakeClient();
      session.join(late);
      expect(late.types()).not.toContain("scratch");
    });
  });

  const NOT_RECORDED = "The cell's run was not fully recorded: disk is full. Fix this, then run the cell again to record it.";
  describe.each([
    ["outputs", "INSERT ON outputs"],
    ["end", "UPDATE ON runs"],
  ])("a run whose %s can't be recorded", (_what, write) => {
    const fillDisk = (db: Database): void => void db.run(`CREATE TRIGGER full BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'disk is full'); END`);

    test("still reaches the clients, who are told once per run, and the queue goes on", async () => {
      const { session, a, b, db } = setup("# %%\nprint('one')\n'two'\n\n# %%\nprint('three')\n4\n");
      fillDisk(db);
      a.clear();
      b.clear();
      const idle = b.next(kernelIs("idle"));
      session.apply(a, { type: "run", cellIds: ["c1", "c2"] });
      await idle;
      for (const client of [a, b]) {
        const outputs = client.got.flatMap((m) => (m.type === "output" ? [m.output] : []));
        expect(outputs.map((o) => (o.kind === "stream" ? o.text : o.kind === "result" ? o.data[0]?.text : o)).join("")).toBe("one\n'two'three\n4");
        expect(client.got.filter((m) => m.type === "runFinished")).toEqual([
          { type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [], unrecorded: NOT_RECORDED },
          { type: "runFinished", cellId: "c2", seq: 2, status: "ok", reads: [], unrecorded: NOT_RECORDED },
        ]);
        expect(client.got.filter((m) => m.type === "kernel")).toEqual([
          { type: "kernel", state: "busy" },
          { type: "kernel", state: "busy", message: NOT_RECORDED }, // c1
          { type: "kernel", state: "busy" }, // c2 starts, which has no notice yet
          { type: "kernel", state: "busy", message: NOT_RECORDED }, // c2
          { type: "kernel", state: "idle", message: NOT_RECORDED }, // still shown once c2 is over
        ]);
      }
      db.run("DROP TRIGGER full");
      const recorded = a.next(kernelIs("idle"));
      session.apply(a, { type: "run", cellIds: ["c1"] });
      expect(await recorded).toEqual({ type: "kernel", state: "idle" });
      expect(a.got).toContainEqual({ type: "runFinished", cellId: "c1", seq: 3, status: "ok", reads: [] });
      expect(db.query("SELECT status FROM runs WHERE seq = 3").get()).toEqual({ status: "ok" });
    });

    test("ends with an error when the kernel dies, which is reported too", async () => {
      const { session, a, b, db } = setup("# %%\nimport os\nos._exit(3)\n");
      fillDisk(db);
      const dead = b.next(kernelIs("dead"));
      session.apply(a, { type: "run", cellIds: ["c1"] });
      expect(await dead).toMatchObject({ message: expect.stringMatching(/stopped unexpectedly.*Restart the kernel.*not fully recorded: disk is full\. Fix this/) });
      expect(b.got).toContainEqual(expect.objectContaining({ type: "output", output: expect.objectContaining({ ename: "KernelDied" }) }));
      expect(b.got).toContainEqual({ type: "runFinished", cellId: "c1", seq: 1, status: "error", reads: [], unrecorded: NOT_RECORDED });
      const idle = a.next(kernelIs("idle"));
      session.apply(a, { type: "restart" });
      await idle;
    });
  });

  test.each([
    ["an output", ["INSERT ON outputs"]],
    ["an output and its end", ["INSERT ON outputs", "UPDATE ON runs"]],
  ])("a restart during a run that lost %s says once that it was not recorded", async (_what, writes) => {
    const { session, a, db } = setup(BUSY);
    writes.forEach((write, i) => db.run(`CREATE TRIGGER full${i} BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'disk is full'); END`));
    const told = a.next((m) => m.type === "kernel" && m.message === NOT_RECORDED);
    session.apply(a, { type: "run", cellIds: ["c1"] });
    await told;
    const idle = a.next(kernelIs("idle"));
    session.apply(a, { type: "restart" });
    expect(await idle).toEqual({
      type: "kernel",
      state: "idle",
      message: `The kernel was restarted, so variables and imports from earlier runs are gone. ${NOT_RECORDED}`,
    });
    expect(a.got).toContainEqual({ type: "runFinished", cellId: "c1", seq: 1, status: "interrupted", reads: [], unrecorded: NOT_RECORDED });
  });

  test("close stops the kernel, stops listening to it and drops the clients (#80)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-close-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDb(join(dir, "nb.db"));
    const { session, a, kernel } = setup("# %%\nimport time\nwhile True:\n    print('tick')\n    time.sleep(0.01)\n\n# %%\ny = 1\n", db);
    const started = a.next((m) => m.type === "output");
    session.apply(a, { type: "run", cellIds: ["c1", "c2"] });
    await started;
    let after = 0; // the kernel keeps printing until it is killed
    const closed = session.close();
    kernel.onMessage(() => (after += 1));
    a.clear();
    const stored = db.query("SELECT count(*) AS n FROM outputs").get();
    await closed;
    expect(after).toBeGreaterThan(0);
    expect(a.got).toEqual([]);
    expect(() => process.kill(kernel.pid ?? 0, 0)).toThrow();
    const reopened = openDb(join(dir, "nb.db"));
    expect(reopened.query("SELECT count(*) AS n FROM outputs").get()).toEqual(stored);
    expect(reopened.query("SELECT status FROM runs").all()).toEqual([{ status: "interrupted" }]);
    reopened.close();
  });

  test("a restart in progress when the session closes leaves no kernel and runs nothing", async () => {
    const { session, a, kernel } = setup();
    session.apply(a, { type: "restart" });
    session.apply(a, { type: "run", cellIds: ["c1"] }); // waits for the new kernel
    a.clear();
    await session.close();
    expect(a.got).toEqual([]);
    expect(() => process.kill(kernel.pid ?? 0, 0)).toThrow();
  });

  test("runs left 'running' by an earlier server are closed when the notebook opens (#71)", () => {
    const db = openDb(":memory:");
    db.run("INSERT INTO runs (notebook, cell_hash, started_at, status) VALUES ('demo.nb.py', 'h', 1, 'running')");
    db.run("INSERT INTO runs (notebook, cell_hash, started_at, status) VALUES ('other.nb.py', 'h', 1, 'running')");
    setup(NOTEBOOK, db);
    expect(db.query("SELECT notebook, status FROM runs ORDER BY seq").all()).toEqual([
      { notebook: "demo.nb.py", status: "interrupted" },
      { notebook: "other.nb.py", status: "running" },
    ]);
  });
});
