// `nb check`. First what counts as the same output, then the real command. Its tests share
// one server, which the first command starts, and each has its own project.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROTOCOL_VERSION, type CellView, type Output } from "@nb/protocol";
import { writeServerInfo } from "@nb/server/state";
import { pairCells, sameOutputs } from "../src/check.ts";
import { OTHER_VERSION } from "../src/run.ts";

const REPO = resolve(import.meta.dir, "../../..");
const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
// With pyplot, as its first import ever can print that it builds a font cache, which the live run must not show.
const hasDeps = python !== null && Bun.spawnSync([python, "-c", "import pandas, matplotlib.pyplot"]).exitCode === 0;

// ── what counts as the same ──────────────────────────────────────────────────

const stdout = (text: string): Output => ({ kind: "stream", name: "stdout", text });
const stderr = (text: string): Output => ({ kind: "stream", name: "stderr", text });
const result = (text: string): Output => ({ kind: "result", data: [{ mime: "text/plain", text }] });
const figure = (blob: string): Output => ({ kind: "display", data: [{ mime: "image/png", blob }] });

test.each<[what: string, a: Output[], b: Output[]]>([
  ["no output", [], []],
  ["stream text split elsewhere", [stdout("a"), stdout("b\n"), stderr("c\n")], [stdout("ab\n"), stderr("c"), stderr("\n")]],
  ["a memory address", [result("<Line object at 0x10f3a>")], [result("<Line object at 0x7fB2c>")]],
  ["a memory address cut in two", [stdout("<X at 0x10"), stdout("f3>\n")], [stdout("<X at 0x99>\n")]],
  ["the number of a run", [stderr("<run-4>:1: UserWarning: old\n")], [stderr("<run-12>:1: UserWarning: old\n")]],
  ["a figure", [figure("a".repeat(64))], [figure("a".repeat(64))]],
  ["a lone surrogate, which SQLite replaces", [stdout("x\ud800y\n"), result("\udcff")], [stdout("x\u{fffd}y\n"), result("\u{fffd}")]],
])("%s is the same output", (_what, a, b) => {
  expect(sameOutputs(a, b)).toBe(true);
  expect(sameOutputs(b, a)).toBe(true);
});

test.each<[what: string, a: Output[], b: Output[]]>([
  ["other text", [stdout("1\n")], [stdout("2\n")]],
  ["no text", [stdout("1\n")], []],
  ["text on stderr", [stdout("1\n")], [stderr("1\n")]],
  ["text on stderr after some on stdout", [stdout("1\n"), stdout("2\n")], [stdout("1\n"), stderr("2\n")]],
  ["another order", [stdout("1\n"), stderr("2\n")], [stderr("2\n"), stdout("1\n")]],
  ["a number in hex", [stdout("0x10f3\n")], [stdout("0x10f4\n")]],
  ["another value", [result("1")], [result("2")]],
  ["a value that was printed", [result("1")], [stdout("1")]],
  ["another representation", [result("1")], [{ kind: "result", data: [{ mime: "text/html", text: "1" }] }]],
  ["another figure", [figure("a".repeat(64))], [figure("b".repeat(64))]],
])("%s is a different output", (_what, a, b) => {
  expect(sameOutputs(a, b)).toBe(false);
  expect(sameOutputs(b, a)).toBe(false);
});

test("the live cells are found again by what they hold, as the fresh session has its own ids", () => {
  const cells = (...sources: string[]): CellView[] => sources.map((source, i) => ({ id: `${sources.length}${i}`, kind: "code", source, attrs: [] }));
  expect(pairCells(cells("a = 1\n", "b = 2\n", "c = 3\n"), cells("c = 3\n", "a = 1\n"))).toEqual(new Map([["20", "32"], ["21", "30"]]));
  // The first was edited in a tab, which adds no newline. The two must not trade places.
  expect(pairCells(cells("x", "x\n"), cells("x\n", "x\n"))).toEqual(new Map([["20", "20"], ["21", "21"]]));
});

// ── the command ──────────────────────────────────────────────────────────────

let root: string;
let project: string;
let projects = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-check-")));
});

afterAll(async () => {
  await nb("server", "stop");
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

function start(args: string[], state = "state"): { child: Bun.Subprocess<"ignore", "pipe", "pipe">; ended: Promise<Result> } {
  const child = Bun.spawn([...NB, ...args], {
    cwd: root,
    env: { ...process.env, XDG_STATE_HOME: join(root, state), NB_PORT: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { child, ended: output.then(([out, err]) => ({ code: child.exitCode, out, err })) };
}

const nb = (...args: string[]): Promise<Result> => start(args).ended;

/** Write a notebook of these cells, given without their `# %%`, and return its path. */
function notebook(...cells: string[]): string {
  const path = join(project, "demo.nb.py");
  writeFileSync(path, cells.map((cell) => `# %%${cell.startsWith(" ") ? "" : "\n"}${cell}\n`).join("\n"));
  return path;
}

async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await Bun.sleep(10);
}

/** Whether a process that isn't this one's child is still there. */
function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

function recordedRuns(): number {
  const db = new Database(join(project, ".nb", "nb.db"), { readonly: true });
  const { length } = db.query("SELECT seq FROM runs").all();
  db.close();
  return length;
}

test("a notebook that shows the same in a fresh kernel passes, and the live session stays as it was", async () => {
  const path = notebook(
    " [md]\n# # Title",
    "n = globals().get('n', 0) + 1",
    "import time, warnings\nprint('a', end='', flush=True)\ntime.sleep(0.1)\nprint('b')\nwarnings.warn('names its run')",
    "object()",
    "'x' * 300_000", // over 256 KiB, so it is a blob
    " skip\nprint('n is', n)",
  );
  const text = readFileSync(path, "utf8");
  await nb("run", path, "--cell", "1"); // so the live kernel's runs have other numbers
  expect((await nb("run", path)).code).toBe(0);
  const runs = recordedRuns();

  expect(await nb("check", path)).toEqual({
    code: 0,
    out: "Cell 1: same output\nCell 2: same output\nCell 3: same output\nCell 4: same output\n4 of 4 code cells match the live session.\n",
    err: "",
  });
  expect(recordedRuns()).toBe(runs);
  expect(await nb("run", path, "--cell", "5")).toEqual({ code: 0, out: "n is 2\n", err: "" });
  expect(readFileSync(path, "utf8")).toBe(text);
}, 20_000);

test("a pinned figure that prints and warns while it is drawn is shown once, and passes", async () => {
  const path = notebook(` pin=a.svg
import sys, types, warnings
class Figure:
    dpi, bbox_inches = 100, None
    def savefig(self, buf, format, **kwargs):
        print("drawn")
        warnings.warn("no glyph", stacklevel=2)
        buf.write(format.encode())
opened = {1: Figure()}
plt = types.ModuleType("matplotlib.pyplot")
plt.get_fignums, plt.figure, plt.close = lambda: list(opened), opened.get, opened.pop
sys.modules["matplotlib.pyplot"] = plt`);
  const run = await nb("run", path);
  expect(run).toMatchObject({ code: 0, out: "drawn\n" });
  expect(run.err.match(/no glyph/g)).toHaveLength(1);
  expect(readFileSync(join(project, "a.svg"), "utf8")).toBe("svg");
  expect(await nb("check", path)).toEqual({ code: 0, out: "Cell 1: same output\n1 of 1 code cells match the live session.\n", err: "" });
}, 15_000);

test("each cell is compared with its own live run after a cell was added above", async () => {
  const path = notebook("print('a')", "print('b')");
  await nb("run", path);
  notebook("print('new')", "print('a')", "print('b')");
  await nb("run", path); // the new cell comes first but has the last id, unlike in the fresh session
  expect(await nb("check", path)).toEqual({
    code: 0,
    out: "Cell 1: same output\nCell 2: same output\nCell 3: same output\n3 of 3 code cells match the live session.\n",
    err: "",
  });
}, 15_000);

test("a cell whose output differs fails the check, which goes on to the others", async () => {
  const path = notebook("n = globals().get('n', 0) + 1\nprint(n)", "print('always')", "print('new')");
  await nb("run", path);
  await nb("run", path); // n is now 2
  notebook("n = globals().get('n', 0) + 1\nprint(n)", "print('always')", "print('edited since')");
  const { code, out, err } = await nb("check", path);
  expect({ code, out }).toEqual({ code: 1, out: "Cell 1: different output\nCell 2: same output\nCell 3: different output\n1 of 3 code cells match the live session.\n" });
  expect(err).toStartWith(`nb: Run "nb run ${path}", then check again.`);
}, 15_000);

test("a cell that the live session didn't finish is compared with nothing, even if it shows nothing", async () => {
  const path = notebook("x = 1", "y = 2", "1 / 0");
  expect((await nb("run", path, "--cell", "1")).code).toBe(0);
  expect((await nb("run", path, "--cell", "3")).code).toBe(1);
  notebook("x = 1", "y = 2", "0 / 1\nNone"); // its live run ended in an error
  const { code, out } = await nb("check", path);
  const none = "no finished run in the live session to compare with";
  expect({ code, out }).toEqual({ code: 1, out: `Cell 1: same output\nCell 2: ${none}\nCell 3: different output\n1 of 3 code cells match the live session.\n` });
}, 15_000);

test("a cell that still runs in the live session is not compared", async () => {
  const path = notebook("import os, time\nopen(f'started-{os.getpid()}', 'w').close()\nwhile not os.path.exists('go'): time.sleep(0.01)");
  const started = (): number => readdirSync(project).filter((name) => name.startsWith("started-")).length;
  const run = start(["run", path]);
  await until(() => started() === 1);
  const check = start(["check", path]);
  await until(() => started() === 2); // in a kernel of its own
  writeFileSync(join(project, "go"), "");
  expect((await run.ended).code).toBe(0);
  expect(await check.ended).toMatchObject({ code: 1, out: expect.stringContaining("Cell 1: no finished run in the live session") });
}, 15_000);

test("a notebook that isn't open is run but not opened", async () => {
  const path = notebook("print('ran')");
  const { code, out, err } = await nb("check", path);
  expect({ code, out }).toEqual({ code: 1, out: "Cell 1: no finished run in the live session to compare with\n0 of 1 code cells match the live session.\n" });
  expect(err).toStartWith(`nb: Run "nb run ${path}", then check again.`);
  expect(existsSync(join(project, ".nb", "nb.db"))).toBe(false); // a session would have made it
  expect((await nb("ls")).out).not.toContain(project);
});

test("a cell that only works with what the live kernel still holds fails the check, with its error", async () => {
  const path = notebook("x = 5", "print(x)", "print('never')");
  expect((await nb("run", path)).code).toBe(0);
  notebook("print(x)", "print('never')");
  expect(await nb("run", path)).toEqual({ code: 0, out: "5\nnever\n", err: "" });
  const { code, out, err } = await nb("check", path);
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toContain("NameError: name 'x' is not defined\n");
  expect(err).toEndWith("nb: Cell 1 failed in a fresh kernel. Fix it, then check again. No cell after it was checked.\n");
}, 15_000);

test.each(["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"] as const)("%s ends the check and its kernel", async (signal) => {
  const path = notebook("import os\nwith open('pid', 'w') as f: f.write(str(os.getpid()))\nos.rename('pid', 'started')\nwhile True: pass");
  const { child, ended } = start(["check", path]);
  await until(() => existsSync(join(project, "started")));
  const pid = Number(readFileSync(join(project, "started"), "utf8"));
  expect(isAlive(pid)).toBe(true);
  await Bun.sleep(300); // long enough for the command to have seen its run start
  child.kill(signal);
  const { code, err } = await ended;
  if (signal !== "SIGKILL") {
    expect(code).toBe(1);
    expect(err).toEndWith("nb: Cell 1 was interrupted. No cell after it was checked.\n");
  }
  await until(() => !isAlive(pid));
}, 15_000);

test("an older server is refused, as it would run the cells in the live kernel", async () => {
  const sent: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Its health answer passes, so only its snapshot's protocol can refuse it.
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : Response.json({ ok: true, pid: process.pid, version: PROTOCOL_VERSION })),
    websocket: {
      open(ws) {
        const cells = [{ id: "c1", kind: "code", source: "x = 1\n", attrs: [] }];
        for (const message of [{ type: "snapshot", protocol: 1, path: "demo.nb.py", cells, version: 0 }, { type: "kernel", state: "idle" }, { type: "joined" }]) {
          ws.send(JSON.stringify(message));
        }
      },
      message: (_ws, message) => void sent.push(String(message)),
    },
  });
  await writeServerInfo(join(root, "old-state", "nb"), { port: server.port ?? 0, token: "t", pid: process.pid });
  try {
    expect(await start(["check", notebook("x = 1")], "old-state").ended).toEqual({ code: 1, out: "", err: `nb: ${OTHER_VERSION}\n` });
    expect(sent).toEqual([]);
  } finally {
    await server.stop(true);
  }
});

test("a command that can't be run says why", async () => {
  const path = notebook("x = 1");
  const cases: [args: string[], message: string][] = [
    [[], '"nb check" takes one notebook. Run nb check <file>.'],
    [[path, path], '"nb check" takes one notebook. Run nb check <file>.'],
    [[join(project, "missing.nb.py")], "missing.nb.py could not be opened"],
  ];
  for (const [args, message] of cases) {
    expect(await nb("check", ...args)).toEqual({ code: 1, out: "", err: expect.stringContaining(`nb: ${args.length === 1 ? `${project}/` : ""}${message}`) });
  }
});

test("a frame that differs only past the rows its CSV holds fails the check, as all of it is compared", async () => {
  // A frame whose CSV and text are the same whatever its last row holds, and pandas' hashing as the kernel finds it.
  const frames = `import sys, types
number = types.SimpleNamespace(kind="i")
class DataFrame:
    __module__ = "pandas"
    columns, dtypes, index = ("a",), [number], types.SimpleNamespace(dtype=number)
    def __init__(self, rows, last): self.shape, self.last = (rows, 1), last
    iloc = property(lambda self: self)
    def __getitem__(self, key): return DataFrame(len(range(self.shape[0])[key[0]]), self.last)
    def to_csv(self, na_rep=""): return "a\\n" + "0\\n" * self.shape[0]
    def to_numpy(self): return types.SimpleNamespace(ravel=list)
    def __repr__(self): return "frame"
class Hashes(bytes):
    def to_numpy(self): return self
sys.modules["pandas.util"] = types.SimpleNamespace(hash_pandas_object=lambda frame, index: Hashes(repr(frame.last).encode()))`;
  const path = notebook(frames, "n = globals().get('n', 0) + 1", "DataFrame(5000, n)", "DataFrame(5000, 'same')");
  await nb("run", path);
  await nb("run", path); // n is now 2 in the live kernel, and 1 in the fresh one
  const { code, out } = await nb("check", path);
  expect({ code, out }).toEqual({
    code: 1,
    out: "Cell 1: same output\nCell 2: same output\nCell 3: different output\nCell 4: same output\n3 of 4 code cells match the live session.\n",
  });
}, 15_000);

// It runs where pandas and matplotlib are installed (set NB_TEST_PYTHON to such a python).
test.skipIf(!hasDeps)("a cut frame of objects that show their address is the same in a fresh kernel", async () => {
  const path = notebook("import pandas as pd\n\nclass O:\n    pass\n\npd.DataFrame({'o': [O() for _ in range(1001)]})");
  expect((await nb("run", path)).code).toBe(0);
  expect(await nb("check", path)).toEqual({ code: 0, out: "Cell 1: same output\n1 of 1 code cells match the live session.\n", err: "" });
}, 60_000);

test("a notebook without code cells has nothing that differs", async () => {
  const path = notebook(" [md]\n# # Title");
  expect(await nb("check", path)).toEqual({ code: 0, out: "0 of 0 code cells match the live session.\n", err: "" });
});

// It runs where pandas and matplotlib are installed (set NB_TEST_PYTHON to such a python).
test.skipIf(!hasDeps)("the iris example shows the same table and figure in a fresh kernel", async () => {
  const iris = join(root, "iris");
  cpSync(join(REPO, "examples", "iris"), iris, { recursive: true, filter: (path) => !/\/\.(venv|nb)$/.test(path) });
  useTestPython(iris);
  const path = join(iris, "iris.nb.py");
  expect((await nb("run", path)).code).toBe(0);
  expect(await nb("check", path)).toMatchObject({ code: 0, out: expect.stringContaining("3 of 3 code cells match the live session.\n") });
}, 120_000);
