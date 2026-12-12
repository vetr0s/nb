import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KernelState, ServerBroadcast } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { KernelProcess } from "../src/kernel/process.ts";
import { Session } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const python = process.env.NB_TEST_PYTHON ?? "python3";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const NOTEBOOK = "# %%\nx = 1\n\n# %%\nprint(x)\n";
const IDLE_MS = 300;
const STOPPED: ServerBroadcast = {
  type: "kernel",
  state: "stopped",
  message: "The kernel was stopped after 0.005 min idle, so in-memory state was lost. Run the cells you need again to rebuild it.",
};

function setup(text = NOTEBOOK) {
  const dir = mkdtempSync(join(tmpdir(), "nb-idle-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const kernel = new KernelProcess({ python, cwd: dir, env: { NB_BLOB_DIR: join(dir, "blobs") } });
  const db = openDb(":memory:");
  const session = new Session({ project: dir, path: "demo.nb.py", text, kernel, db, idleTimeoutMinutes: IDLE_MS / 60_000 });
  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => (closed ??= session.close());
  cleanups.push(close);
  const client = new FakeClient();
  session.join(client);
  client.clear();
  const run = (...cellIds: string[]): void => session.apply(client, { type: "run", cellIds });
  return { session, client, kernel, db, dir, run, close };
}

const kernelIs = (state: KernelState) => (m: ServerBroadcast) => m.type === "kernel" && m.state === state;
const states = (client: FakeClient): KernelState[] => client.got.flatMap((m) => (m.type === "kernel" ? [m.state] : []));
const printed = (client: FakeClient): string[] =>
  client.got.flatMap((m) => (m.type === "output" && m.output.kind === "stream" ? [m.output.text] : []));

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await Bun.sleep(5);
}

function isAlive(pid: number | undefined): boolean {
  try {
    return process.kill(pid ?? 0, 0);
  } catch {
    return false;
  }
}

describe("idle shutdown", () => {
  test("an idle kernel stops, clients are told the state was lost, and outputs stay, marked order (#101)", async () => {
    const { session, client, kernel, run } = setup();
    const stopped = client.next(kernelIs("stopped"));
    run("c1", "c2");
    expect(await stopped).toEqual(STOPPED);
    await until(() => !isAlive(kernel.pid));
    expect(states(client)).toEqual(["busy", "idle", "stopped"]); // not also reported as a crash
    const order: ServerBroadcast = { type: "freshness", cells: [{ cellId: "c1", state: "order" }, { cellId: "c2", state: "order" }] };
    expect(client.got.filter((m) => m.type === "freshness")).toEqual([order]);

    const late = new FakeClient();
    session.join(late);
    expect(late.got.slice(1)).toEqual([
      STOPPED,
      { type: "runStarted", cellId: "c1", seq: 1, source: "x = 1\n" }, // without its vars, which are gone
      { type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [] },
      { type: "runStarted", cellId: "c2", seq: 2, source: "print(x)\n" },
      { type: "output", cellId: "c2", seq: 2, output: { kind: "stream", name: "stdout", text: "1\n" } },
      { type: "runFinished", cellId: "c2", seq: 2, status: "ok", reads: [] },
      order,
      { type: "joined" },
    ]);
  });

  test("a run after the stop starts a new kernel, which stops when idle too", async () => {
    const { client, run } = setup("# %%\nx = 1\n\n# %%\nprint('x' in dir())\n\n# %%\nprint('last')\n");
    const stopped = client.next(kernelIs("stopped"));
    run("c1");
    await stopped;
    client.clear();
    const stoppedAgain = client.next(kernelIs("stopped"));
    run("c2", "c3");
    await stoppedAgain;
    expect(printed(client)).toEqual(["False\n", "last\n"]);
    expect(states(client)).toEqual(["starting", "idle", "busy", "idle", "stopped"]);
  });

  test("a restart starts a stopped kernel", async () => {
    const { client, session, kernel } = setup();
    await client.next(kernelIs("stopped"));
    const idle = client.next(kernelIs("idle"));
    session.apply(client, { type: "restart" });
    await idle;
    expect(isAlive(kernel.pid)).toBe(true);
  });

  test("a cell that runs for longer than the timeout isn't cut off, and the time counts from its end", async () => {
    const { client, run } = setup(`# %%\nimport time\ntime.sleep(${(IDLE_MS * 2) / 1000})\nprint('done')\n`);
    const idle = client.next(kernelIs("idle"));
    const stopped = client.next(kernelIs("stopped"));
    run("c1");
    await idle;
    const idleSince = performance.now();
    expect(printed(client)).toEqual(["done\n"]);
    await stopped;
    expect(performance.now() - idleSince).toBeGreaterThan(IDLE_MS * 0.9);
  });

  test("a run requested while the kernel stops lets it write its open files first", async () => {
    const { client, dir, run } = setup("# %%\nf = open('out.txt', 'w')\nprint(f.write('kept'))\n\n# %%\nprint('new')\n");
    const stopped = client.next(kernelIs("stopped"));
    run("c1");
    await stopped;
    const output = client.next((m) => m.type === "output" && m.cellId === "c2");
    run("c2"); // the old process is still exiting
    expect(await output).toMatchObject({ output: { text: "new\n" } });
    expect(readFileSync(join(dir, "out.txt"), "utf8")).toBe("kept");
  });

  test("an outside save or a run of no cells doesn't start a stopped kernel", async () => {
    const { session, client, kernel, run } = setup();
    const stopped = client.next(kernelIs("stopped"));
    run("c1", "c2");
    await stopped;
    client.clear();
    session.reload(NOTEBOOK.replace("print(x)", "print(x + 1)"));
    run();
    expect(client.types()).toEqual(["snapshot", "freshness"]);
    expect(client.got[1]).toEqual({ type: "freshness", cells: [{ cellId: "c2", state: "stale" }] });
    await until(() => !isAlive(kernel.pid));
  });

  test("a kernel left idle by a run that couldn't be recorded stops too", async () => {
    const { client, db, run } = setup();
    db.run("CREATE TRIGGER full BEFORE INSERT ON runs WHEN (SELECT count(*) FROM runs) = 1 BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    const stopped = client.next(kernelIs("stopped"));
    run("c1", "c2");
    expect(await stopped).toEqual(STOPPED);
    expect(client.got).toContainEqual({ type: "kernel", state: "idle", message: expect.stringContaining("disk is full") });
  });

  test("a closed session has no idle stop left, even if it closes during a restart", async () => {
    const { session, client, kernel, close } = setup();
    let stops = 0;
    session.apply(client, { type: "restart" });
    await close();
    kernel.stop = async () => void (stops += 1);
    await Bun.sleep(IDLE_MS * 1.5);
    expect(stops).toBe(0);
  });
});
