// Drives the real `nb vars` command. The tests share one server, which the first command starts, and each has its own project.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../..");
const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
const hasPandas = python !== null && Bun.spawnSync([python, "-c", "import pandas"]).exitCode === 0;
const hasNumpy = python !== null && Bun.spawnSync([python, "-c", "import numpy"]).exitCode === 0;
const USAGE = 'nb: "nb vars" takes one notebook. Run nb vars <file> [--json].\n';

let root: string;
let project: string;
let projects = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-vars-")));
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

function start(args: string[], cwd = project): { child: Bun.Subprocess<"ignore", "pipe", "pipe">; result: Promise<Result> } {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  const env = { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" };
  const child = Bun.spawn([...NB, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { child, result: output.then(([out, err]) => ({ code: child.exitCode, out, err })) };
}

const nb = (...args: string[]): Promise<Result> => start(args).result;

async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await Bun.sleep(10);
}

test("it lists the live kernel's globals with their types, and runs no cell", async () => {
  writeFileSync(join(project, "a.nb.py"), "# %%\nimport os\nopen('ran', 'a').write('x')\nn = 1\ns = 'text'\ndef f(): pass\n");
  expect(await nb("run", "a.nb.py")).toEqual({ code: 0, out: "", err: "" });
  expect(await nb("vars", "a.nb.py")).toEqual({ code: 0, out: "n  int\ns  str\n", err: "" });
  expect(await nb("vars", "a.nb.py", "--json")).toEqual({ code: 0, out: '{"name":"n","type":"int"}\n{"name":"s","type":"str"}\n', err: "" });
  expect(readFileSync(join(project, "ran"), "utf8")).toBe("x");
}, 20_000);

test("a notebook whose kernel isn't running has no globals, and isn't opened for them", async () => {
  writeFileSync(join(project, "a.nb.py"), "# %%\nn = 1\n");
  const none = "The kernel has no globals to list. Run the cells that make them, as with nb run a.nb.py.\n";
  expect(await nb("vars", "a.nb.py")).toEqual({ code: 0, out: none, err: "" });
  expect(await nb("vars", "a.nb.py", "--json")).toEqual({ code: 0, out: "", err: "" });
  expect(existsSync(join(project, ".nb"))).toBe(false);
}, 20_000);

test("while a cell runs, it says so and lists the globals once the cell ends", async () => {
  writeFileSync(join(project, "a.nb.py"), "# %%\nimport os, time\nx = 1\nopen('started', 'w').close()\nwhile not os.path.exists('go'): time.sleep(0.01)\n");
  const run = start(["run", "a.nb.py"]);
  await until(() => existsSync(join(project, "started")));
  const vars = start(["vars", "a.nb.py"]);
  let ended = false;
  void vars.child.exited.then(() => (ended = true));
  await Bun.sleep(500);
  expect(ended).toBe(false);
  writeFileSync(join(project, "go"), "");
  expect(await vars.result).toEqual({ code: 0, out: "x  int\n", err: "nb: A cell is running. The kernel lists its globals once it ends.\n" });
  expect(await run.result).toEqual({ code: 0, out: "", err: "" });
}, 20_000);

test.skipIf(!hasNumpy)("an array shows its shape as Python writes it", async () => {
  writeFileSync(join(project, "a.nb.py"), "# %%\nimport numpy as np\nv = np.arange(3)\nmatrix = np.zeros((2, 3))\n");
  expect(await nb("run", "a.nb.py")).toEqual({ code: 0, out: "", err: "" });
  expect(await nb("vars", "a.nb.py")).toEqual({ code: 0, out: "v       ndarray  (3,)\nmatrix  ndarray  (2, 3)\n", err: "" });
}, 20_000);

test.skipIf(!hasPandas)("names and column labels in wide characters keep their types in line", async () => {
  writeFileSync(join(project, "a.nb.py"), "# %%\nimport pandas as pd\nデータ = 1\nx = 2\ndf = pd.DataFrame({'名前': [1], 'a': [2.0]})\n");
  expect(await nb("run", "a.nb.py")).toEqual({ code: 0, out: "", err: "" });
  const { code, out, err } = await nb("vars", "a.nb.py");
  expect({ code, err }).toEqual({ code: 0, err: "" });
  const column = (start: string, value: string): number => {
    const line = out.split("\n").find((l) => l.startsWith(start)) ?? "";
    return Bun.stringWidth(line.slice(0, line.indexOf(value, start.length)));
  };
  expect(column("データ ", "int")).toBe(column("x ", "int"));
  expect(column("  名前 ", "int64")).toBe(column("  a ", "float64"));
}, 20_000);

test("without one notebook, it says how to use it", async () => {
  expect(await nb("vars")).toEqual({ code: 1, out: "", err: USAGE });
  expect(await nb("vars", "a.nb.py", "b.nb.py")).toEqual({ code: 1, out: "", err: USAGE });
});

// The acceptance check. It runs where pandas is installed (set NB_TEST_PYTHON to such a python).
test.skipIf(!hasPandas)("after iris's first code cell, it lists df with its shape and its columns with dtypes", async () => {
  const iris = join(root, "iris");
  cpSync(join(REPO, "examples", "iris"), iris, { recursive: true, filter: (path) => !/\/\.(venv|nb)$/.test(path) });
  useTestPython(iris);
  expect(await start(["run", "iris.nb.py", "--cell", "1"], iris).result).toMatchObject({ code: 0, out: "" });
  const text = await start(["vars", "iris.nb.py"], iris).result;
  expect(text).toMatchObject({ code: 0, err: "" });
  const strings = "(object|str)"; // pandas 3 reads text as `str`
  expect(text.out).toMatch(new RegExp(`^df  DataFrame  \\(150, 5\\)\n  sepal_length  float64\n  sepal_width   float64\n  petal_length  float64\n  petal_width   float64\n  species       ${strings}\n$`));
  const json = await start(["vars", "iris.nb.py", "--json"], iris).result;
  expect(json).toMatchObject({ code: 0, err: "" });
  expect(json.out.trimEnd().split("\n").map((line) => JSON.parse(line) as unknown)).toEqual([
    {
      name: "df",
      type: "DataFrame",
      shape: [150, 5],
      columns: [
        { name: "sepal_length", dtype: "float64" },
        { name: "sepal_width", dtype: "float64" },
        { name: "petal_length", dtype: "float64" },
        { name: "petal_width", dtype: "float64" },
        { name: "species", dtype: expect.stringMatching(new RegExp(`^${strings}$`)) },
      ],
    },
  ]);
}, 120_000);
