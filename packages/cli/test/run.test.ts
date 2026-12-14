// Drives the real `nb run` command. The tests share one server, which the first
// `nb run` starts, and each has its own project.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CSV_KEPT, FRAME_SHAPE, PROTOCOL_VERSION, type ServerBroadcast } from "@nb/protocol";
import { readServerInfo, writeServerInfo } from "@nb/server/state";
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

type Child = Bun.Subprocess<"ignore", "pipe", "pipe">;

function spawn(command: string[], cwd = root): Child {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  return Bun.spawn(command, {
    cwd,
    env: { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

function start(args: string[], cwd = root, wrapper: string[] = []): { child: Child; result: Promise<Result> } {
  const child = spawn([...wrapper, ...NB, ...args], cwd);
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

/** Make one kind of write to the project's database fail. The notebook must have been opened before. */
function fillDisk(write: string): void {
  const db = new Database(join(project, ".nb", "nb.db"));
  db.run(`CREATE TRIGGER full BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'disk is full'); END`);
  db.close();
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

test("--cell takes a cell's name, which still finds it after a cell is inserted above", async () => {
  const path = notebook(" name=load\nprint('load')", "print('plot')");
  expect(await nbRun(path, "--cell", "load")).toEqual({ code: 0, out: "load\n", err: "" });
  notebook("print('inserted')", " name=load\nprint('load')", "print('plot')");
  expect(await nbRun(path, "--cell", "1")).toEqual({ code: 0, out: "inserted\n", err: "" }); // the session has the new file
  expect(await nbRun(path, "--cell", "load")).toEqual({ code: 0, out: "load\n", err: "" });
  expect(await nbRun("--cell=load", path)).toEqual({ code: 0, out: "load\n", err: "" });
});

test("an unknown name exits 1, lists the code cells' names and runs nothing", async () => {
  const path = notebook(" name=load\nopen('ran', 'w').close()", " [md] name=notes\n# Notes", " name='the plot'\nopen('ran', 'w').close()", "print('unnamed')");
  const unknown = await nbRun(path, "--cell", "nope");
  expect(unknown).toEqual({ code: 1, out: "", err: expect.stringContaining("There is no cell nope. The notebook has 3 code cells. Their names are load, the plot.") });
  expect(await nbRun(path, "--cell", "notes")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Their names are load, the plot.") });
  expect(existsSync(join(project, "ran"))).toBe(false);

  notebook("open('ran', 'w').close()");
  expect(await nbRun(path, "--cell", "load")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("The notebook has 1 code cell. None has a name=.") });
  expect(existsSync(join(project, "ran"))).toBe(false);
});

test("a name on two cells runs neither and says so, and a number beats a name that looks like one", async () => {
  const path = notebook(" name=load\nprint('first')", " name=load\nprint('second')", " name=1\nprint('named 1')");
  expect(await nbRun(path, "--cell", "load")).toEqual({ code: 1, out: "", err: expect.stringContaining("Cells 1, 2 are all named load. Rename all but one, or give a number.") });
  expect(await nbRun(path, "--cell", "1")).toEqual({ code: 0, out: "first\n", err: "" });
});

test("a run stops at the first cell that fails, with its traceback", async () => {
  const path = notebook("print('first')", "1 / 0", "print('never')");
  const { code, out, err } = await nbRun(path);
  expect({ code, out }).toEqual({ code: 1, out: "first\n" });
  expect(err).toContain("Traceback");
  expect(err).toContain("ZeroDivisionError: division by zero\n");
  expect(err).toContain("nb: Cell 2 failed");

  notebook("import nb_no_such_module");
  expect((await nbRun(path)).err).toContain(`Install the package nb_no_such_module with "nb add nb_no_such_module" if you know`);
});

test("a module next to a notebook in a subfolder is explained, not offered as a package", async () => {
  mkdirSync(join(project, "notes"));
  writeFileSync(join(project, "notes", "near.py"), "");
  const path = join(project, "notes", "near.nb.py");
  writeFileSync(path, "# %%\nimport near\n");
  const { code, err } = await nbRun(path);
  expect(code).toBe(1);
  expect(err).toContain("ModuleNotFoundError: No module named 'near'\nCells import from the project folder, so they don't find notes/near.py.");
  expect(err).not.toContain("Install");
});

test("a traceback names runs, not cells, and shows the source as it was in that run", async () => {
  const path = notebook("def f():\n    return 1 / 0", "g = f", "g()  # fails");
  for (const [call, def] of [[3, 1], [6, 4]]) {
    const { err } = await nbRun(path);
    expect(err).not.toContain("<cell-");
    expect(err).toContain(`File "<run-${call}>", line 1, in <module>\n    g()  # fails\n`);
    expect(err).toContain(`File "<run-${def}>", line 2, in f\n    return 1 / 0\n`);
    expect(err).toContain("nb: Cell 3 failed");
  }

  notebook("def f():\n    return 2 / 0\nprint('edited')", "g = f", "g()  # fails");
  expect(await nbRun(path, "--cell", "1")).toEqual({ code: 0, out: "edited\n", err: "" });
  const { err } = await nbRun(path, "--cell", "3"); // g is still the f of run 4
  expect(err).toContain('File "<run-4>", line 2, in f\n    return 1 / 0\n');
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

test.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("%s interrupts the cell and keeps the kernel", async (signal) => {
  const path = notebook(`x = 5\n${STARTED}\nwhile True: pass`, "print('never')", " skip\nprint(x)");
  const { child, result } = start(["run", path]);
  await until(() => existsSync(join(project, "started")));
  child.kill(signal);
  const { code, out, err } = await result;
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toContain("KeyboardInterrupt");
  expect(err).toContain("nb: Cell 1 was interrupted");
  expect(await nbRun(path, "--cell", "3")).toEqual({ code: 0, out: "5\n", err: "" });
});

test("ctrl-c while Python starts ends the command at once, and the cell never runs", async () => {
  const waits = "touch spawned\nwhile [ ! -e go ]; do sleep 0.05; done";
  writeFileSync(join(project, ".venv", "bin", "python"), `#!/bin/sh\n${waits}\nexec '${python}' "$@"\n`);
  const path = notebook("open('made', 'w').close()", " skip\nimport os\nprint(os.path.exists('made'))");
  const { child, result } = start(["run", path]);
  await until(() => existsSync(join(project, "spawned")));
  await Bun.sleep(500); // long enough to join and start its run
  child.kill("SIGINT");
  expect(await result).toEqual({ code: 1, out: "", err: "nb: Cell 1 was interrupted. No cell after it was run.\n" });
  writeFileSync(join(project, "go"), "");
  expect(await nbRun(path, "--cell", "2")).toEqual({ code: 0, out: "False\n", err: "" });
});

test("a second signal of another kind ends only the command, and the cell's cleanup goes on", async () => {
  const cleanup = "open('stopping', 'w').close()\n    time.sleep(0.5)\n    saved = True";
  const path = notebook(`saved = False\ntry:\n    ${STARTED}\n    while True: pass\nexcept KeyboardInterrupt:\n    ${cleanup}`, " skip\nprint(saved)");
  const { child, result } = start(["run", path]);
  await until(() => existsSync(join(project, "started")));
  child.kill("SIGHUP");
  await until(() => existsSync(join(project, "stopping")) || child.signalCode !== null);
  child.kill("SIGTERM");
  expect(await result).toEqual({ code: null, out: "", err: "" });
  expect(child.signalCode).toBe("SIGTERM");
  expect(await nbRun(path, "--cell", "2")).toEqual({ code: 0, out: "True\n", err: "" });
});

test("a hang-up ends the cell and the command even if nothing can be printed any more", async () => {
  const path = notebook(`x = 5\n${STARTED}\nwhile True: pass`, " skip\nprint(x)");
  const child = spawn([...NB, "run", path]);
  await until(() => existsSync(join(project, "started")));
  await Promise.all([child.stdout.cancel(), child.stderr.cancel()]);
  child.kill("SIGHUP");
  await child.exited;
  expect(child.exitCode).toBe(1);
  expect(await nbRun(path, "--cell", "2")).toEqual({ code: 0, out: "5\n", err: "" });
});

test("a hang-up doesn't end a run started with nohup", async () => {
  const path = notebook(`${STARTED}\nimport os\nwhile not os.path.exists('go'): time.sleep(0.01)\nprint('done')`);
  const nohup = ["sh", "-c", `trap "" HUP; exec "$@"`, "sh"]; // the real one can fail on macOS: "can't detach from console"
  const { child, result } = start(["run", path], root, nohup);
  await until(() => existsSync(join(project, "started")));
  child.kill("SIGHUP");
  await Bun.sleep(300); // long enough to interrupt the cell
  writeFileSync(join(project, "go"), "");
  expect(await result).toEqual({ code: 0, out: "done\n", err: "" });
});

test("ctrl-c ends the run even if the cell finishes well", async () => {
  const path = notebook(`try:\n    ${STARTED}\n    while True: pass\nexcept KeyboardInterrupt: print('saved')`, "print('never')");
  const { child, result } = start(["run", path]);
  await until(() => existsSync(join(project, "started")));
  child.kill("SIGINT");
  expect(await result).toEqual({ code: 1, out: "saved\n", err: "nb: Cell 1 was interrupted. No cell after it was run.\n" });
});

const catchesCtrlC = (cleanup: string): string => `import sys\ntry:\n    ${STARTED}\n    while True: pass\nexcept KeyboardInterrupt: ${cleanup}`;

test.each<[who: string, cells: string[], out: string, err: string]>([
  ["the interrupted cell", [catchesCtrlC("print('saved', end='', file=sys.stderr)")], "", "saved\nnb: Cell 1 was interrupted. No cell after it was run.\n"],
  ["an earlier cell", ["import sys\nprint('warn', end='', file=sys.stderr)", catchesCtrlC("print('saved')")], "saved\n", "warn\nnb: Cell 2 was interrupted. No cell after it was run.\n"],
])("the line about ctrl-c is on its own line if %s left one open", async (_who, cells, out, err) => {
  const { child, result } = start(["run", notebook(...cells)]);
  await until(() => existsSync(join(project, "started")));
  child.kill("SIGINT");
  expect(await result).toEqual({ code: 1, out, err });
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

test("ctrl-c while another client's cell runs takes back the cell, and the other one goes on", async () => {
  const path = notebook(
    "import os, time\nprint('waiting', flush=True)\nwhile not os.path.exists('go'): time.sleep(0.01)\nended = 'well'",
    "open('ran', 'w').close()",
    " skip\nprint(ended, os.path.exists('ran'))",
  );
  expect(await nbRun(path, "--cell", "3")).toMatchObject({ code: 1 }); // opens the notebook
  await runInTab("demo.nb.py", "c1");
  const { child, result } = start(["run", path, "--cell", "2"]);
  await Bun.sleep(1000); // long enough to join and queue its run
  child.kill("SIGINT");
  expect(await result).toEqual({ code: 1, out: "", err: expect.stringContaining("nb: The code was not run, because it was cancelled first.") });
  writeFileSync(join(project, "go"), "");
  expect(await nbRun(path, "--cell", "3")).toEqual({ code: 0, out: "well False\n", err: "" });
});

test("a run that waits for another client's cell says which, and nb interrupt ends the wait", async () => {
  const path = notebook(`${STARTED}\nwhile True: pass`, "print('next')");
  const killed = start(["run", path]);
  await until(() => existsSync(join(project, "started")));
  killed.child.kill("SIGKILL");
  await killed.child.exited;
  const waiting = start(["run", path, "--cell", "2"]);
  await Bun.sleep(2000);
  expect(await start(["interrupt", path]).result).toEqual({ code: 0, out: "", err: "" });
  const { code, out, err } = await waiting.result;
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toContain(`nb: Cell 2 waits for cell 1 to finish. Run "nb interrupt ${path}" to stop it.`);
  expect(err).toContain("The code was not run, because the notebook was interrupted first.");
}, 15_000);

/** A cell that adds a line to the file `log`, and then does `more`. */
const logs = (line: string, more = ""): string => `with open('log', 'a') as f: print('${line}', file=f)\n${more}`;
const logged = (): string => readFileSync(join(project, "log"), "utf8");

test("an edited cell runs once, ctrl-c stops it, and the next run works", async () => {
  const path = notebook("x = 1", logs("v1"));
  await nbRun(path);
  notebook("x = 1", logs("v2", `${STARTED}\nwhile True: pass`));
  const { child, result } = start(["run", path]);
  await until(() => existsSync(join(project, "started")));
  child.kill("SIGINT");
  expect(await result).toEqual({ code: 1, out: "", err: expect.stringContaining("nb: Cell 2 was interrupted") });
  notebook("x = 1", logs("v3", "print('fixed')"));
  await Bun.sleep(1200); // now the server has noticed the save before the run
  expect(await nbRun(path)).toEqual({ code: 0, out: "fixed\n", err: "" });
  expect(logged()).toBe("v1\nv2\nv3\n");
}, 15_000);

test("a cell edited during the run runs once, in its turn", async () => {
  const first = `${STARTED}\nimport os\nwhile not os.path.exists('go'): time.sleep(0.01)`;
  const path = notebook(first, logs("second"), logs("old"));
  const { result } = start(["run", path]);
  await until(() => existsSync(join(project, "started")));
  notebook(first, logs("second"), logs("new"));
  await Bun.sleep(1200); // long enough for the server to notice
  writeFileSync(join(project, "go"), "");
  expect(await result).toEqual({ code: 0, out: "", err: "" });
  expect(logged()).toBe("second\nnew\n");
}, 15_000);

test("ctrl-c also stops a re-run that an open tab caused", async () => {
  const path = notebook("print('tab', flush=True)", "x = 1");
  await nbRun(path);
  await runInTab("demo.nb.py", "c1");
  notebook("print('tab', flush=True)", `${STARTED}\nwhile True: pass`);
  await until(() => existsSync(join(project, "started")));
  const { child, result } = start(["run", path]);
  await Bun.sleep(1000); // long enough to join and queue its run
  child.kill("SIGINT");
  expect(await result).toEqual({ code: 1, out: "", err: expect.stringContaining("cancelled first") });
  expect(await nbRun(path, "--cell", "1")).toEqual({ code: 0, out: "tab\n", err: "" });
}, 15_000);

test("with a tab open, nb run takes over an edited cell's re-run, so it runs once and all of it is printed", async () => {
  const path = notebook(logs("v1"), "print('tab', flush=True)");
  await nbRun(path);
  await runInTab("demo.nb.py", "c2");
  notebook(logs("v2", `print('before', flush=True)\n${STARTED}\nimport os\nwhile not os.path.exists('go'): time.sleep(0.01)\nprint('after')`), "print('tab', flush=True)");
  await until(() => existsSync(join(project, "started")));
  const child = spawn([...NB, "run", path]);
  const err = new Response(child.stderr).text();
  let out = "";
  for await (const chunk of child.stdout) {
    out += new TextDecoder().decode(chunk);
    if (out === "before\n") writeFileSync(join(project, "go"), ""); // printed only once nb run took the re-run over
  }
  expect({ code: await child.exited, out, err: await err }).toEqual({ code: 0, out: "before\nafter\ntab\n", err: "" });
  expect(logged()).toBe("v1\nv2\n");
}, 15_000);

/** Run `nb run <path>` with its stdout piped into a shell command, in a process group of their own. */
async function pipeInto(reader: string, path: string, state = join(root, "state"), pipe = "|"): Promise<{ out: string; err: string }> {
  const piped = Bun.spawn(["sh", "-c", `"$@" ${pipe} { ${reader}; }`, "sh", ...NB, "run", path], {
    cwd: project,
    env: { ...process.env, XDG_STATE_HOME: state, NB_PORT: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const [out, err] = await Promise.all([new Response(piped.stdout).text(), new Response(piped.stderr).text()]);
  return { out: out.trim(), err };
}

const printed = (length: number): ServerBroadcast => ({ type: "output", cellId: "c1", seq: 1, output: { kind: "stream", name: "stdout", text: "x".repeat(length) } });
const ENDED = { type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [] } as const;

test.each<[what: string, paused: ServerBroadcast[], resumed: ServerBroadcast[], length: number]>([
  ["an output", Array(5).fill(printed(100_000)), [ENDED], 500_000], // each is more than a pipe holds
  ["a notice", [printed(65_536), { ...ENDED, unrecorded: "Not recorded." }], [], 65_536 + "\nnb: Cell 1: Not recorded.\n".length], // the output just fills the pipe
])("while its reader pauses at %s, nb run still answers the server's pings, and no text is lost", async (_what, paused, resumed, length) => {
  const path = notebook("print('not run')");
  const hold = join(project, "hold"); // the reader pauses while it exists
  writeFileSync(hold, "");
  // Not the real server, which drops a client that answers no pings only after 2 minutes.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : Response.json({ ok: true, pid: process.pid, version: PROTOCOL_VERSION })),
    websocket: {
      open(ws) {
        send(ws, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "demo.nb.py", cells: [{ id: "c1", kind: "code", source: "", attrs: [] }], version: 0 });
        send(ws, { type: "kernel", state: "idle" });
      },
      message(ws) {
        send(ws, { type: "runStarted", cellId: "c1", seq: 1, source: "", yours: true });
        for (const message of paused) send(ws, message);
        setTimeout(() => ws.ping(), 500); // by now it waits for the reader
      },
      pong(ws) {
        rmSync(hold);
        for (const message of resumed) send(ws, message);
      },
    },
  });
  const send = (ws: Bun.ServerWebSocket, message: ServerBroadcast): void => void ws.send(JSON.stringify(message));
  const state = join(project, "state");
  await writeServerInfo(join(state, "nb"), { port: server.port ?? 0, token: "t", pid: process.pid });
  try {
    expect(await pipeInto("while [ -e hold ]; do sleep 0.05; done; wc -c", path, state, "2>&1 |")).toEqual({ out: String(length), err: "" });
  } finally {
    await server.stop(true);
  }
});

test("a reader that closes the pipe ends the cell, and the command with one line", async () => {
  const path = notebook("x = 5\nwhile True: print('x' * 99_999, flush=True)", "x = 'never'", " skip\nprint(x)");
  expect(await pipeInto("head -c 1", path)).toEqual({ out: "x", err: expect.stringMatching(/^nb: .*EPIPE.*\n$/) });
  expect(await nbRun(path, "--cell", "3")).toEqual({ code: 0, out: "5\n", err: "" });
});

test("ctrl-c that also ends the reader interrupts the cell only once", async () => {
  const path = notebook(`try:\n    ${STARTED}\n    while True: pass\nexcept KeyboardInterrupt:\n    print('saving', flush=True)\n    time.sleep(0.5)\n    open('saved', 'w').close()`);
  // As a terminal does, this sends ctrl-c to the whole process group.
  const { err } = await pipeInto("exec <&-; while [ ! -e started ]; do sleep 0.05; done; kill -INT 0", path);
  expect(err).toMatch(/^nb: .*EPIPE.*\n$/);
  expect(existsSync(join(project, "saved"))).toBe(true);
});

test("a run that the server drops ends the command, with the reason", async () => {
  const path = notebook("print('ran')");
  await nbRun(path);
  fillDisk("INSERT ON runs");
  expect(await nbRun(path)).toEqual({ code: 1, out: "", err: expect.stringContaining("could not be recorded: disk is full") });
});

test("a run after .nb was deleted says to stop the server, and that helps", async () => {
  const path = notebook("print('ran')");
  expect(await nbRun(path)).toEqual({ code: 0, out: "ran\n", err: "" });
  rmSync(join(project, ".nb"), { recursive: true });
  const { code, out, err } = await nbRun(path);
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toMatch(/^nb: .*\.nb\/nb\.db was deleted or replaced while the notebook was open\. Run "nb server stop", then open the notebook again\..*\n$/);
  expect((await start(["server", "stop"]).result).code).toBe(0);
  expect((await start(["server", "start"]).result).code).toBe(0);
  expect(await nbRun(path)).toEqual({ code: 0, out: "ran\n", err: "" });
  const db = new Database(join(project, ".nb", "nb.db"), { readonly: true });
  expect(db.query("SELECT notebook, status FROM runs").all()).toEqual([{ notebook: "demo.nb.py", status: "ok" }]);
  db.close();
}, 15_000);

test("a cell that deletes .nb still prints and exits 0, and a notice says to stop the server", async () => {
  const { code, out, err } = await nbRun(notebook("import shutil\nshutil.rmtree('.nb')\nprint('ran')"));
  expect({ code, out }).toEqual({ code: 0, out: "ran\n" });
  expect(err).toMatch(/^nb: Cell 1: The cell's run was not recorded, because \.nb\/nb\.db was deleted or replaced while the notebook was open\. Run "nb server stop", then open the notebook again\..*\n$/);
});

test("a cell that deletes nb.db-wal still prints and exits 0, and its notice says what helps", async () => {
  const path = notebook("import os\nos.unlink('.nb/nb.db-wal')\nprint('ran')");
  const lost =
    '.nb/nb.db-wal was deleted or replaced while the notebook was open. Run "nb server stop", then open the notebook again. This stops all kernels, so their variables are lost. Recent runs may be missing from the database.\n';
  expect(await nbRun(path)).toEqual({ code: 0, out: "ran\n", err: `nb: Cell 1: The cell's run may not have been recorded, because ${lost}` });
  expect(await nbRun(path)).toEqual({ code: 1, out: "", err: `nb: The notebook's outputs could not be read, because ${lost}` });
  expect((await start(["server", "stop"]).result).code).toBe(0);
  expect((await start(["server", "start"]).result).code).toBe(0);
  notebook("print('again')");
  expect(await nbRun(path)).toEqual({ code: 0, out: "again\n", err: "" });
  const db = new Database(join(project, ".nb", "nb.db"), { readonly: true });
  expect(db.query("SELECT status FROM runs JOIN outputs ON run = seq WHERE text = 'again\n'").all()).toEqual([{ status: "ok" }]);
  db.close();
}, 15_000);

test("a second notebook is refused after a backup was moved over nb.db, as the old WAL would overwrite it", async () => {
  const path = notebook("print('ran')");
  const second = join(project, "b.nb.py");
  cpSync(path, second);
  expect(await nbRun(path)).toEqual({ code: 0, out: "ran\n", err: "" });
  const backup = join(project, "backup.db");
  const db = new Database(join(project, ".nb", "nb.db"));
  db.run("VACUUM INTO ?", [backup]);
  db.close();
  renameSync(backup, join(project, ".nb", "nb.db"));
  const { code, out, err } = await nbRun(second);
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toMatch(/^nb: The notebook was not opened, because \.nb\/nb\.db was deleted or replaced while demo\.nb\.py was open\. Run "nb server stop", .*delete \.nb\/nb\.db-wal and \.nb\/nb\.db-shm after the stop.*\n$/);
});

test("a second notebook is refused after nb.db-wal was deleted, and stopping the server helps", async () => {
  const path = notebook("print('ran')");
  const second = join(project, "b.nb.py");
  cpSync(path, second);
  expect(await nbRun(path)).toEqual({ code: 0, out: "ran\n", err: "" });
  rmSync(join(project, ".nb", "nb.db-wal"));
  const lost =
    'The notebook was not opened, because .nb/nb.db-wal was deleted or replaced while demo.nb.py was open. Run "nb server stop", then open the notebook again. This stops all kernels, so their variables are lost. Recent runs may be missing from the database.\n';
  expect(await nbRun(second)).toEqual({ code: 1, out: "", err: `nb: ${lost}` });
  expect((await start(["server", "stop"]).result).code).toBe(0);
  expect(await nbRun(second)).toEqual({ code: 0, out: "ran\n", err: "" });
  const db = new Database(join(project, ".nb", "nb.db"), { readonly: true });
  expect(db.query("SELECT status FROM runs WHERE notebook = 'b.nb.py'").all()).toEqual([{ status: "ok" }]);
  db.close();
}, 15_000);

describe.each(["INSERT ON outputs", "UPDATE ON runs"])("when %s fails, nb run says once that the run was not fully recorded", (write) => {
  const NOTICE = "nb: Cell 1: The cell's run was not fully recorded: disk is full. Fix this, then run the cell again to record it.\n";

  test("and a cell that succeeded still exits 0", async () => {
    const path = notebook("print('one')\n'two'");
    expect(await nbRun(path)).toEqual({ code: 0, out: "one\n'two'\n", err: "" });
    fillDisk(write);
    expect(await nbRun(path)).toEqual({ code: 0, out: "one\n'two'\n", err: NOTICE });
    notebook("print('one')\n'two'", "print('three')");
    expect(await nbRun(path)).toEqual({ code: 0, out: "one\n'two'\nthree\n", err: NOTICE + NOTICE.replace("Cell 1", "Cell 2") }); // once per cell
  });

  test("and the notice is on its own line if a cell left one open", async () => {
    const path = notebook("print('50%', end='')", "import sys\nprint('done', file=sys.stderr)");
    expect(await nbRun(path, "--cell", "1")).toEqual({ code: 0, out: "50%", err: "" }); // no newline without a notice
    fillDisk(write);
    const notices = `\n${NOTICE}done\n${NOTICE.replace("Cell 1", "Cell 2")}`; // the first one also ended stdout's line
    expect(await nbRun(path)).toEqual({ code: 0, out: "50%", err: notices });
    expect(await pipeInto("cat", path, undefined, "2>&1 |")).toEqual({ out: `50%${notices}`.trim(), err: "" });
    notebook("import sys\nsys.stderr.write('warn')");
    expect(await nbRun(path)).toEqual({ code: 0, out: "4\n", err: `warn\n${NOTICE}` }); // 4 is what write() returns
    notebook("import sys\nprint('wa', end='', file=sys.stderr, flush=True)\nprint('rn', file=sys.stderr)"); // a later write ends the line
    expect(await nbRun(path)).toEqual({ code: 0, out: "", err: `warn\n${NOTICE}` });
  }, 15_000);

  test("and a cell that failed still prints its traceback and exits 1", async () => {
    const path = notebook("1 / 0", "print('never')");
    expect((await nbRun(path)).err).not.toContain("recorded");
    fillDisk(write);
    const { code, out, err } = await nbRun(path);
    expect({ code, out }).toEqual({ code: 1, out: "" });
    expect(err.split(NOTICE)).toEqual([expect.stringMatching(/^Traceback[^]*ZeroDivisionError: division by zero\n$/), expect.stringMatching(/^nb: Cell 1 failed.*\n$/)]);
  });

  test("and ctrl-c still interrupts the cell", async () => {
    const path = notebook(`${STARTED}\nwhile True: pass`, " skip\nx = 1");
    await nbRun(path, "--cell", "2");
    fillDisk(write);
    const { child, result } = start(["run", path]);
    await until(() => existsSync(join(project, "started")));
    child.kill("SIGINT");
    const { code, err } = await result;
    expect(code).toBe(1);
    expect(err.split(NOTICE)).toEqual([expect.stringContaining("KeyboardInterrupt"), expect.stringMatching(/^nb: Cell 1 was interrupted.*\n$/)]);
  });

  test("and a closed pipe still ends the command with its error", async () => {
    const path = notebook("while True: print('x' * 99_999, flush=True)", " skip\nx = 1");
    await nbRun(path, "--cell", "2");
    fillDisk(write);
    const { out, err } = await pipeInto("head -c 1", path);
    expect(out).toBe("x");
    expect(err.split(NOTICE)).toEqual(["", expect.stringMatching(/^nb: .*EPIPE.*\n$/)]);
  });

  test.each(["done\n", "done"])("and the exit code stays 0 if the notice after %j can't be printed", async (text) => {
    const path = notebook(`${STARTED}\nimport os\nwhile not os.path.exists('go'): time.sleep(0.01)\nprint(${JSON.stringify(text)}, end='')`, " skip\nx = 1");
    await nbRun(path, "--cell", "2");
    fillDisk(write);
    const child = spawn([...NB, "run", path]);
    await until(() => existsSync(join(project, "started")));
    await child.stderr.cancel();
    writeFileSync(join(project, "go"), "");
    expect(await new Response(child.stdout).text()).toBe(text);
    expect(await child.exited).toBe(0);
  });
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

test("a notebook whose folder became a project while it was open says to stop the server, and that helps", async () => {
  const notes = join(project, "notes");
  useTestPython(notes);
  const path = join(notes, "where.nb.py");
  writeFileSync(path, "import os\nprint(os.getcwd())\n");
  expect(await nbRun(path)).toEqual({ code: 0, out: `${project}\n`, err: "" });
  writeFileSync(join(notes, "pyproject.toml"), "");
  const advice = `To open it in the project ${notes} instead, run "nb server stop" first. This stops all kernels, so their variables are lost.`;
  expect(await nbRun(path)).toEqual({ code: 1, out: "", err: `nb: ${path} is already open in the project ${project}. Open it from there. ${advice}\n` });
  expect((await start(["server", "stop"]).result).code).toBe(0);
  expect(await nbRun(path)).toEqual({ code: 0, out: `${notes}\n`, err: "" });
}, 15_000);

test("a notebook in a subfolder imports the project's modules", async () => {
  writeFileSync(join(project, "helper.py"), "answer = 42\n");
  writeFileSync(join(project, "queue.py"), "raise RuntimeError('not for the kernel')\n");
  const path = join(project, "notes", "demo.nb.py");
  mkdirSync(join(project, "notes"));
  writeFileSync(path, "import helper\nprint(helper.answer)\n");
  expect(await nbRun(path)).toEqual({ code: 0, out: "42\n", err: "" });
});

test("a run rewrites pinned files, and says when it can't", async () => {
  const svg = (text: string): string =>
    ` pin=figures/a.svg\nclass S:\n    def _repr_svg_(self): return '<svg>${text}</svg>'\n    def __repr__(self): return '${text}'\nS()`;
  const cells = [" pin=b.svg\nprint('no figure', end='')", "print('last')"];
  const err = "\nnb: Cell 2: b.svg was not written, because the cell shows no figure. Show one, or change its pin.\n";
  for (const text of ["one", "two"]) {
    expect(await nbRun(notebook(svg(text), ...cells))).toEqual({ code: 0, out: `${text}\nno figurelast\n`, err });
    expect(readFileSync(join(project, "figures", "a.svg"), "utf8")).toBe(`<svg>${text}</svg>`);
  }
  expect(existsSync(join(project, "b.svg"))).toBe(false);
});

test("a command that can't be run says why, and runs nothing", async () => {
  const path = notebook("open('ran', 'w').close()", " [md]\n# Notes");
  writeFileSync(join(project, "data.csv"), "a,b\n");
  const cases: [args: string[], message: string][] = [
    [[], "nb run <file> [--cell N|name]"],
    [[path, "1"], "nb run <file> [--cell N|name]"],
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

test("the error when the server stops is on its own line if the cell left one open", async () => {
  const path = notebook(`import sys\nprint('warn', end='', file=sys.stderr, flush=True)\n${STARTED}\nwhile True: pass`);
  const { result } = start(["run", path]);
  await until(() => existsSync(join(project, "started")));
  await start(["server", "stop"]).result;
  expect(await result).toEqual({ code: 1, out: "", err: expect.stringMatching(/^warn\nnb: The nb server stopped.*\n$/) });
});

// ── --json ───────────────────────────────────────────────────────────────────

/** The objects that `nb run --json` printed, one per line. */
function parsed(out: string): unknown[] {
  expect(out).toEndWith("\n");
  return out.slice(0, -1).split("\n").map((line) => JSON.parse(line) as unknown);
}

/** Where the kernel stores these bytes. */
const blobOf = (dir: string, bytes: string | Uint8Array): string => join(dir, ".nb", "blobs", new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><text>é</text></svg>';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 256 }, (_, i) => i)]);
const CSV = `${"a".repeat(300_000)}\n`; // a header alone over 256 KiB, so the kernel keeps no row and it arrives as a blob

test("--json prints an object per cell run, with text outputs as text and an image or table as its blob's path", async () => {
  const path = notebook(
    " [md]\n# # Title",
    " name=load\nimport sys\nfor i in range(3): print(i, end='', flush=True)\nprint('out')\nprint('err', end='', file=sys.stderr, flush=True)\nprint('!', file=sys.stderr)\nprint('again')\n'value'",
    " skip\nprint('skipped')",
    `class Png:\n    def _repr_png_(self): return bytes(${JSON.stringify([...PNG])})\n    def __repr__(self): return 'png'\nPng()`,
    `class Svg:\n    def _repr_svg_(self): return ${JSON.stringify(SVG)}\n    def _repr_html_(self): return '<b>html</b>'\n    def __repr__(self): return 'svg'\nSvg()`,
    // The kernel tells a pandas frame by its type's name and module, and cuts it with iloc.
    "class DataFrame:\n    __module__ = 'pandas'\n    def __init__(self, rows): self.shape = (rows, 1)\n    iloc = property(lambda self: self)\n" +
      "    def __getitem__(self, key): return DataFrame(min(self.shape[0], key[0].stop))\n" +
      "    def to_csv(self, na_rep=''): return 'a' * 300_000 + '\\n' + 'y\\n' * self.shape[0]\n    def __repr__(self): return 'frame'\nDataFrame(200_000)",
    "'x' * 300_000", // its text/plain is a blob too
  );
  const { code, out, err } = await nbRun(path, "--json");
  expect({ code, err }).toEqual({ code: 0, err: "" });
  const [load, png, svg, frame, long, ...rest] = parsed(out);
  const ok = { name: null, status: "ok", freshness: "fresh" };
  expect(load).toEqual({
    number: 1,
    name: "load",
    status: "ok",
    freshness: "fresh",
    outputs: [
      { kind: "stream", name: "stdout", text: "012out\n" },
      { kind: "stream", name: "stderr", text: "err!\n" },
      { kind: "stream", name: "stdout", text: "again\n" },
      { kind: "result", data: [{ mime: "text/plain", text: "'value'" }] },
    ],
  });
  expect(png).toEqual({ number: 3, ...ok, outputs: [{ kind: "result", data: [{ mime: "image/png", path: blobOf(project, PNG) }, { mime: "text/plain", text: "png" }] }] });
  expect(svg).toEqual({ number: 4, ...ok, outputs: [{ kind: "result", data: [{ mime: "image/svg+xml", text: SVG }, { mime: "text/plain", text: "svg" }] }] });
  // The shape and the rows kept show that the CSV was cut.
  const frameData = [{ mime: "text/csv", path: blobOf(project, CSV) }, { mime: FRAME_SHAPE, text: "200000×1" }, { mime: CSV_KEPT, text: "0" }, { mime: "text/plain", text: "frame" }];
  expect(frame).toEqual({ number: 5, ...ok, outputs: [{ kind: "result", data: frameData }] });
  const value = { number: 6, ...ok, outputs: [{ kind: "result", data: [{ mime: "text/plain", text: `'${"x".repeat(300_000)}'` }] }] };
  expect(JSON.stringify(long) === JSON.stringify(value)).toBe(true); // not toEqual: a failure would print it all
  expect(rest).toEqual([]);
  expect(readFileSync(blobOf(project, PNG))).toEqual(Buffer.from(PNG));
  expect(readFileSync(blobOf(project, CSV), "utf8") === CSV).toBe(true);
}, 20_000);

test("--json gives a failing cell's traceback and advice, runs no cell after it, and exits 1", async () => {
  const path = notebook("print('first')", "1 / 0", "print('never')");
  const { code, out, err } = await nbRun(path, "--json");
  expect({ code, err }).toEqual({ code: 1, err: "nb: Cell 2 failed. Fix it, then run it again. No cell after it was run.\n" });
  expect(parsed(out)).toEqual([
    { number: 1, name: null, status: "ok", freshness: "fresh", outputs: [{ kind: "stream", name: "stdout", text: "first\n" }] },
    {
      number: 2,
      name: null,
      status: "error",
      freshness: "fresh",
      outputs: [{ kind: "error", ename: "ZeroDivisionError", evalue: "division by zero", traceback: expect.stringMatching(/^Traceback \(most recent call last\):\n[^]*\nZeroDivisionError: division by zero\n$/) }],
    },
  ]);

  notebook("import nb_no_such_module");
  const missing = await nbRun(path, "--json");
  expect(missing.code).toBe(1);
  expect(parsed(missing.out)).toMatchObject([
    { status: "error", outputs: [{ kind: "error", ename: "ModuleNotFoundError", install: { package: "nb_no_such_module", message: expect.stringContaining('"nb add nb_no_such_module"') } }] },
  ]);
});

test("--json gives a cell's freshness as its run ends", async () => {
  writeFileSync(join(project, "data.txt"), "a");
  const rewrite = `import subprocess, sys\nsubprocess.run([sys.executable, '-c', "open('data.txt', 'w').write('b')"], check=True)`;
  const path = notebook(`print(open('data.txt').read())\n${rewrite}`, "print('below')");
  const { code, out } = await nbRun(path, "--json");
  expect(code).toBe(0);
  // Another program changed what the first cell read during its run.
  expect(parsed(out)).toMatchObject([{ number: 1, freshness: "stale" }, { number: 2, freshness: "fresh" }]);
});

test("ctrl-c during a --json run prints the cell as interrupted and exits 1", async () => {
  const path = notebook(`print('before', flush=True)\n${STARTED}\nwhile True: pass`, "print('never')");
  const { child, result } = start(["run", path, "--json"]);
  await until(() => existsSync(join(project, "started")));
  child.kill("SIGINT");
  const { code, out, err } = await result;
  expect({ code, err }).toEqual({ code: 1, err: "nb: Cell 1 was interrupted. No cell after it was run.\n" });
  expect(parsed(out)).toMatchObject([{ number: 1, status: "interrupted", outputs: [{ kind: "stream", text: "before\n" }, { kind: "error", ename: "KeyboardInterrupt" }] }]);
});

test("--json is refused by a command without a JSON form, before it does anything", async () => {
  const path = notebook("open('ran', 'w').close()");
  for (const args of [[], ["ls"], ["check", path], ["export", path, "--to", "py"], ["out", path, "1"], ["history", path], ["attach", path]]) {
    const name = ["nb", ...args.slice(0, 1)].join(" ");
    const err = `nb: "${name}" has no --json form. Run it without --json. Only nb run, nb status and nb vars have one.\n`;
    expect({ args, ...(await start([...args, "--json"]).result) }).toEqual({ args, code: 1, out: "", err }); // root has no notebook to open
  }
  expect(existsSync(join(project, "ran")) || existsSync(join(project, ".nb"))).toBe(false);
  expect((await start(["--help"]).result).out).toContain("nb run <file> [--cell N|name] [--json]");
});

test("an unknown command with --json is reported as unknown, not as lacking a JSON form", async () => {
  const { code, out, err } = await start(["bogus", "--json"]).result;
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toStartWith('nb: unknown command "bogus". Run "nb --help" for the list.\n');
  expect(err).toContain("nb run <file> [--cell N|name] [--json]"); // the usage text
  expect(err).not.toContain("--json form");
});

// The acceptance check. It runs where pandas and matplotlib are installed (set NB_TEST_PYTHON to such a python).
test.skipIf(!hasDeps)("the iris example runs", async () => {
  const iris = join(root, "iris");
  cpSync(join(REPO, "examples", "iris"), iris, { recursive: true, filter: (path) => !/\/\.(venv|nb)$/.test(path) });
  useTestPython(iris);
  rmSync(join(iris, "figures"), { recursive: true, force: true });
  const result = await nbRun(join(iris, "iris.nb.py"));
  expect(result).toMatchObject({ code: 0 }); // matplotlib can print about its font cache
  expect(result.out).toMatch(/species.*\nsetosa .*\nversicolor .*\nvirginica .*\n$/);
  expect(readdirSync(join(iris, ".nb", "blobs")).length).toBeGreaterThan(0); // the figure
  expect(readFileSync(join(iris, "figures", "petal.svg"), "utf8")).toContain("<svg");
}, 120_000);

test.skipIf(!hasDeps)("the iris example runs with --json, an object per code cell, and a broken cell gives its traceback and exit 1", async () => {
  const iris = join(root, "iris-json");
  cpSync(join(REPO, "examples", "iris"), iris, { recursive: true, filter: (path) => !/\/\.(venv|nb)$/.test(path) });
  useTestPython(iris);
  const path = join(iris, "iris.nb.py");
  const { code, out } = await nbRun(path, "--json");
  expect(code).toBe(0);
  const cells = parsed(out);
  const ok = { name: null, status: "ok", freshness: "fresh" };
  expect(cells).toMatchObject([{ number: 1, ...ok }, { number: 2, ...ok }, { number: 3, ...ok }]);
  expect(cells[1]).toMatchObject({
    outputs: [
      {
        kind: "result",
        data: [{ mime: "text/csv", text: expect.stringMatching(/^species,sepal_length,/) }, { mime: FRAME_SHAPE, text: "3×4" }, { mime: "text/plain", text: expect.stringContaining("setosa") }],
      },
    ],
  });
  // matplotlib can print about its font cache before the figure
  const [figure] = (cells[2] as { outputs: { kind: string; data?: { mime: string; path: string }[] }[] }).outputs.filter((o) => o.kind === "display");
  expect(figure?.data).toEqual([{ mime: "image/png", path: expect.any(String) }]);
  const png = figure?.data?.[0]?.path ?? "";
  expect(png).toStartWith(`${join(iris, ".nb", "blobs")}/`);
  expect([...readFileSync(png).subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

  writeFileSync(path, readFileSync(path, "utf8").replace('groupby("species")', 'groupby("specie")'));
  const broken = await nbRun(path, "--json");
  expect(broken.code).toBe(1);
  expect(broken.err).toContain("nb: Cell 2 failed.");
  expect(parsed(broken.out)).toMatchObject([
    { number: 1, status: "ok" },
    { number: 2, status: "error", outputs: [{ kind: "error", ename: "KeyError", traceback: expect.stringMatching(/^Traceback \(most recent call last\):\n[^]*KeyError: 'specie'\n$/) }] },
  ]);
}, 120_000);
