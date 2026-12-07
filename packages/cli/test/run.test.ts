// Drives the real `nb run` command. The tests share one server, which the first
// `nb run` starts, and each has its own project.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ServerBroadcast } from "@nb/protocol";
import { readServerInfo } from "@nb/server/state";
import { FakeClient } from "../../server/test/fixtures/fake-client.ts";

const REPO = resolve(import.meta.dir, "../../..");
const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
const hasDeps = python !== null && Bun.spawnSync([python, "-c", "import pandas, matplotlib"]).exitCode === 0;

let root: string;
let project: string;
let projects = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-run-")));
});

afterAll(async () => {
  await start(["server", "stop"]).result;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  project = join(root, `project-${++projects}`);
  useTestPython(project);
  writeFileSync(join(project, "pyproject.toml"), "");
});

/** Give a project the test Python as its .venv, so nothing has to be created. */
function useTestPython(dir: string): void {
  mkdirSync(join(dir, ".venv", "bin"), { recursive: true });
  writeFileSync(join(dir, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
}

interface Result {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

function start(args: string[], cwd = root): { child: Bun.Subprocess<"ignore", "pipe", "pipe">; result: Promise<Result> } {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  const child = Bun.spawn([...NB, ...args], {
    cwd,
    env: { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { child, result: output.then(([out, err]) => ({ code: child.exitCode, out, err })) };
}

const nbRun = (...args: string[]): Promise<Result> => start(["run", ...args]).result;

/** Write a notebook of these cells, given without their `# %%`, and return its path. */
function notebook(...cells: string[]): string {
  const path = join(project, "demo.nb.py");
  writeFileSync(path, cells.map((cell) => `# %%${cell.startsWith(" ") ? "" : "\n"}${cell}\n`).join("\n"));
  return path;
}

/** Python that makes the file `started`, late enough for `nb run` to have seen its run start. */
const STARTED = "import time; time.sleep(0.3); open('started', 'w').close()";

async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await Bun.sleep(10);
}

/** Run a cell from another client, as a browser tab does. Resolves once it has printed something. */
async function runInTab(path: string, cellId: string): Promise<void> {
  const info = await readServerInfo(join(root, "state", "nb"));
  const tab = new FakeClient();
  const url = `ws://127.0.0.1:${info?.port}/ws?${new URLSearchParams({ project, path })}`;
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${info?.token}` } } as unknown as string[]);
  ws.onmessage = (event) => tab.send(JSON.parse(String(event.data)) as ServerBroadcast);
  ws.onopen = () => ws.send(JSON.stringify({ type: "run", cellIds: [cellId] }));
  const started = await tab.next((m) => m.type === "runStarted" && m.yours === true);
  await tab.next((m) => m.type === "output" && started.type === "runStarted" && m.seq === started.seq);
}

test("a run prints the text outputs, records them and leaves the file alone", async () => {
  const path = notebook(
    " [md]\n# # Title",
    "import sys\nprint('out')\nprint('err', file=sys.stderr)",
    " skip\nprint('skipped')",
    "class Table:\n    def _repr_html_(self): return '<b>html</b>'\n    def __repr__(self): return 'plain'\nTable()",
    "'x' * 300_000", // over 256 KiB, so it arrives as a blob
  );
  const before = readFileSync(path, "utf8");
  const { code, out, err } = await nbRun(path);
  expect({ code, err }).toEqual({ code: 0, err: "err\n" });
  expect(out === `out\nplain\n'${"x".repeat(300_000)}'\n`).toBe(true); // not toBe: a failure would print it all
  expect(readFileSync(path, "utf8")).toBe(before);
  const db = new Database(join(project, ".nb", "nb.db"), { readonly: true });
  expect(db.query("SELECT notebook, status FROM runs").all()).toEqual(Array(3).fill({ notebook: "demo.nb.py", status: "ok" }));
  db.close();
});

test("--cell runs one code cell in the live kernel, even a skipped one", async () => {
  const path = notebook("x = 1", " [md]\n# Notes", " skip\nx += 1\nprint('x is', x)", "print('last')");
  expect(await nbRun(path)).toEqual({ code: 0, out: "last\n", err: "" });
  expect(await nbRun(path, "--cell", "2")).toEqual({ code: 0, out: "x is 2\n", err: "" });
  expect(await nbRun("--cell=2", path)).toEqual({ code: 0, out: "x is 3\n", err: "" });
});

test("a run stops at the first cell that fails, with its traceback", async () => {
  const path = notebook("print('first')", "1 / 0", "print('never')");
  const { code, out, err } = await nbRun(path);
  expect({ code, out }).toEqual({ code: 1, out: "first\n" });
  expect(err).toContain("Traceback");
  expect(err).toContain("ZeroDivisionError: division by zero\n");
  expect(err).toContain("nb: Cell 2 failed");

  notebook("import nb_no_such_module");
  expect((await nbRun(path)).err).toContain("Install the package nb_no_such_module");
});

test("a kernel that a cell killed is replaced by the next run", async () => {
  const path = notebook("import os\nif os.path.exists('die'): os._exit(3)\nprint('alive')");
  writeFileSync(join(project, "die"), "");
  const died = await nbRun(path);
  expect(died).toMatchObject({ code: 1, out: "" });
  expect(died.err).toContain("KernelDied: The kernel stopped (exit code 3)");
  rmSync(join(project, "die"));
  expect(await nbRun(path)).toEqual({ code: 0, out: "alive\n", err: "" });
});

test("a Python that can't start is reported with the reason, every time", async () => {
  const path = notebook("print('ran')");
  chmodSync(join(project, ".venv", "bin", "python"), 0o644);
  for (let i = 0; i < 2; i++) {
    expect(await nbRun(path)).toEqual({ code: 1, out: "", err: expect.stringContaining("Check the project's Python") });
  }
  chmodSync(join(project, ".venv", "bin", "python"), 0o755);
  expect(await nbRun(path)).toEqual({ code: 0, out: "ran\n", err: "" });
});

test("ctrl-c interrupts the cell and keeps the kernel", async () => {
  const path = notebook(`x = 5\n${STARTED}\nwhile True: pass`, "print('never')", " skip\nprint(x)");
  const { child, result } = start(["run", path]);
  await until(() => existsSync(join(project, "started")));
  child.kill("SIGINT");
  const { code, out, err } = await result;
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toContain("KeyboardInterrupt");
  expect(err).toContain("nb: Cell 1 was interrupted");
  expect(await nbRun(path, "--cell", "3")).toEqual({ code: 0, out: "5\n", err: "" });
});

test("ctrl-c ends the run even if the cell finishes well", async () => {
  const path = notebook(`try:\n    ${STARTED}\n    while True: pass\nexcept KeyboardInterrupt: print('saved')`, "print('never')");
  const { child, result } = start(["run", path]);
  await until(() => existsSync(join(project, "started")));
  child.kill("SIGINT");
  expect(await result).toEqual({ code: 1, out: "saved\n", err: "nb: Cell 1 was interrupted. No cell after it was run.\n" });
});

test("a run waits for another client's run of the same cell, and prints only its own", async () => {
  const path = notebook("import os, time\nn = globals().get('n', 0) + 1\nprint('run', n, flush=True)\nwhile not os.path.exists('go'): time.sleep(0.01)");
  writeFileSync(join(project, "go"), "");
  expect(await nbRun(path)).toEqual({ code: 0, out: "run 1\n", err: "" });
  rmSync(join(project, "go"));
  await runInTab("demo.nb.py", "c1");
  const { child, result } = start(["run", path]);
  await Bun.sleep(500); // long enough to join and queue its run
  expect(child.exitCode).toBeNull();
  writeFileSync(join(project, "go"), "");
  expect(await result).toEqual({ code: 0, out: "run 3\n", err: "" });
});

test("a run that the server drops ends the command, with the reason", async () => {
  const path = notebook("print('ran')");
  await nbRun(path);
  const db = new Database(join(project, ".nb", "nb.db"));
  db.run("CREATE TRIGGER full BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  db.close();
  expect(await nbRun(path)).toEqual({ code: 1, out: "", err: expect.stringContaining("could not be recorded: disk is full") });
});

test("the project is the nearest folder with a pyproject.toml or an nb database, else the notebook's own", async () => {
  const where = "import os\nprint(os.getcwd())";
  const deep = join(project, "a", "b");
  mkdirSync(deep, { recursive: true });
  const path = join(deep, "where.nb.py");
  writeFileSync(path, where);
  symlinkSync(path, join(root, "link.nb.py"));
  expect(await start(["run", "where.nb.py"], deep).result).toEqual({ code: 0, out: `${project}\n`, err: "" });
  expect(await nbRun("link.nb.py")).toEqual({ code: 0, out: `${project}\n`, err: "" });

  // Without its pyproject.toml, the database still marks the project.
  rmSync(join(project, "pyproject.toml"));
  expect(await nbRun(path)).toEqual({ code: 0, out: `${project}\n`, err: "" });

  const alone = join(root, "alone");
  useTestPython(alone);
  writeFileSync(join(alone, "where.nb.py"), where);
  expect(await nbRun(join(alone, "where.nb.py"))).toEqual({ code: 0, out: `${alone}\n`, err: "" });
});

test("a command that can't be run says why, and runs nothing", async () => {
  const path = notebook("open('ran', 'w').close()", " [md]\n# Notes");
  writeFileSync(join(project, "data.csv"), "a,b\n");
  const cases: [args: string[], message: string][] = [
    [[], "nb run <file> [--cell N]"],
    [[path, "1"], "nb run <file> [--cell N]"],
    [[path, "--cel", "1"], "--cel"],
    [[path, "--cell"], "--cell"],
    [[path, "--cell", "0"], "1 code cell"],
    [[path, "--cell", "2"], "1 code cell"],
    [[path, "--cell", "1.5"], "1 code cell"],
    [[path, "--cell", "one"], "1 code cell"],
    [[join(project, "missing.nb.py")], "missing.nb.py"],
    [[join(project, "data.csv")], "is not a notebook"],
  ];
  for (const [args, message] of cases) {
    const { code, out, err } = await nbRun(...args);
    expect({ args, code, out, err }).toEqual({ args, code: 1, out: "", err: expect.stringContaining(message) });
    expect(err).toStartWith("nb: ");
  }
  expect(existsSync(join(project, "ran"))).toBe(false);
}, 15_000);

test("a server that stops during the run ends it with an error, after what was printed", async () => {
  const path = notebook(`print('before', flush=True)\n${STARTED}\nwhile True: pass`);
  const { result } = start(["run", path]);
  await until(() => existsSync(join(project, "started")));
  await start(["server", "stop"]).result;
  expect(await result).toEqual({ code: 1, out: "before\n", err: expect.stringContaining("server stopped") });
});

// The acceptance check. It runs where pandas and matplotlib are installed (set NB_TEST_PYTHON to such a python).
test.skipIf(!hasDeps)("the iris example runs", async () => {
  const iris = join(root, "iris");
  cpSync(join(REPO, "examples", "iris"), iris, { recursive: true, filter: (path) => !/\/\.(venv|nb)$/.test(path) });
  useTestPython(iris);
  const result = await nbRun(join(iris, "iris.nb.py"));
  expect(result).toMatchObject({ code: 0 }); // matplotlib can print about its font cache
  expect(result.out).toMatch(/species.*\nsetosa .*\nversicolor .*\nvirginica .*\n$/);
  expect(readdirSync(join(iris, ".nb", "blobs")).length).toBeGreaterThan(0); // the figure
}, 120_000);
