// `nb out`. The tests share one server, which the first command starts, and each has its own project.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../..");
const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
const hasDeps = python !== null && Bun.spawnSync([python, "-c", "import pandas, matplotlib"]).exitCode === 0;

let root: string;
let project: string;
let projects = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-out-")));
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

function spawnNb(cwd: string, args: string[]) {
  return Bun.spawn([...NB, ...args], {
    cwd,
    env: { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

function nbIn(cwd: string, ...args: string[]): Promise<Result> {
  const child = spawnNb(cwd, args);
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return output.then(([out, err]) => ({ code: child.exitCode, out, err }));
}

const nb = (...args: string[]): Promise<Result> => nbIn(root, ...args);

/** Write a notebook of these cells, given without their `# %%`, and return its path. */
function notebook(...cells: string[]): string {
  const path = join(project, "demo.nb.py");
  writeFileSync(path, cells.map((cell) => `# %%${cell.startsWith(" ") ? "" : "\n"}${cell}\n`).join("\n"));
  return path;
}

function recordedRuns(dir: string): number {
  const db = new Database(join(dir, ".nb", "nb.db"), { readonly: true });
  const { length } = db.query("SELECT seq FROM runs").all();
  db.close();
  return length;
}

/** The blob that holds exactly these bytes, which only a stored output can have made. */
function storedBlob(dir: string, bytes: Uint8Array): Buffer {
  return readFileSync(join(dir, ".nb", "blobs", new Bun.CryptoHasher("sha256").update(bytes).digest("hex")));
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><text>é</text></svg>\n';
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 256 }, (_, i) => i)];

/** Cells that print, fail, show an SVG and show a PNG, and one that never runs. */
function demo(): string {
  return notebook(
    " name=load\nimport sys\nprint('loaded')\nprint('careful', file=sys.stderr)\n'value'",
    "1 / 0",
    `class Svg:\n    def _repr_svg_(self): return ${JSON.stringify(SVG)}\nSvg()`,
    `class Png:\n    def _repr_png_(self): return bytes(${JSON.stringify(PNG)})\nPng()`,
    "z = 3",
  );
}

async function runCells(path: string, ...cells: string[]): Promise<void> {
  for (const cell of cells) expect((await nb("run", path, "--cell", cell)).code).toBe(0);
}

test("a cell's latest outputs print as nb run printed them, by number or name, and nothing runs", async () => {
  const path = demo();
  const load = await nb("run", path, "--cell", "1");
  const failed = await nb("run", path, "--cell", "2");
  expect(load).toEqual({ code: 0, out: "loaded\n'value'\n", err: "careful\n" });
  const text = readFileSync(path, "utf8");
  const runs = recordedRuns(project);

  expect(await nb("out", path, "1")).toEqual(load);
  expect(await nb("out", path, "load")).toEqual(load);
  const error = await nb("out", path, "2");
  expect(error).toMatchObject({ code: 0, out: "" });
  expect(error.err).toContain("ZeroDivisionError: division by zero");
  expect(failed.err).toBe(`${error.err}nb: Cell 2 failed. Fix it, then run it again. No cell after it was run.\n`);
  expect(recordedRuns(project)).toBe(runs);
  expect(readFileSync(path, "utf8")).toBe(text);
}, 20_000);

test("--to writes the stored output of the extension's type, byte for byte", async () => {
  const path = demo();
  await runCells(path, "3", "4");
  const runs = recordedRuns(project);

  const svg = join(project, "fig.svg");
  expect(await nb("out", path, "3", "--to", svg)).toEqual({ code: 0, out: "", err: "" });
  expect(readFileSync(svg)).toEqual(Buffer.from(SVG));

  const png = join(project, "fig.png");
  expect(await nb("out", path, "4", "--to", png)).toEqual({ code: 0, out: "", err: "" });
  expect(readFileSync(png)).toEqual(Buffer.from(PNG));
  expect(storedBlob(project, readFileSync(png))).toEqual(Buffer.from(PNG));
  expect(recordedRuns(project)).toBe(runs);
}, 20_000);

test("--to of a type the cell lacks exits 1, names the types it has, and writes nothing", async () => {
  const path = demo();
  await runCells(path, "1", "3");
  const png = join(project, "fig.png");
  expect(await nb("out", path, "3", "--to", png)).toEqual({
    code: 1,
    out: "",
    err: "nb: Cell 3 has no png output. It has svg. Give --to a path that ends in one of them.\n",
  });
  const csv = join(project, "fig.csv");
  expect(await nb("out", path, "load", "--to", csv)).toEqual({
    code: 1,
    out: "",
    err: `nb: Cell 1 has no csv output, nor any image, table or HTML to write. Run nb out ${path} load to print what it shows.\n`,
  });
  expect(existsSync(png) || existsSync(csv)).toBe(false);
}, 20_000);

test("--to takes only a path whose extension names a type, and says so before opening anything", async () => {
  const path = demo();
  const usage = "nb: --to takes a path that ends in .png, .svg, .csv or .html.\n";
  expect(await nb("out", path, "1", "--to", join(project, "fig.jpg"))).toEqual({ code: 1, out: "", err: usage });
  expect(await nb("out", path, "1", "--to", join(project, "fig"))).toEqual({ code: 1, out: "", err: usage });
  expect(existsSync(join(project, ".nb", "nb.db"))).toBe(false);
});

test("--to takes an extension in any case, as a pin does, and writes to the path as given", async () => {
  const big = `<svg xmlns="http://www.w3.org/2000/svg"><!--${"é".repeat(150_000)}--></svg>`; // over the inline limit, so a blob
  const path = notebook(`class Svg:\n    def _repr_svg_(self): return '<svg xmlns="http://www.w3.org/2000/svg"><!--' + 'é' * 150_000 + '--></svg>'\nSvg()`);
  await runCells(path, "1");
  const svg = join(project, "FIG.SVG");
  expect(await nb("out", path, "1", "--to", svg)).toEqual({ code: 0, out: "", err: "" });
  expect(readdirSync(project)).toContain("FIG.SVG");
  expect(storedBlob(project, readFileSync(svg))).toEqual(Buffer.from(big));
  const usage = "nb: --to takes a path that ends in .png, .svg, .csv or .html.\n";
  expect(await nb("out", path, "1", "--to", join(project, "fig.JPG"))).toEqual({ code: 1, out: "", err: usage });
}, 20_000);

test("a path that can't be written says so, and what to do", async () => {
  const path = demo();
  await runCells(path, "3");
  const svg = join(project, "missing", "fig.svg");
  const { code, out, err } = await nb("out", path, "3", "--to", svg);
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toStartWith(`nb: ${svg} could not be written (`);
  expect(err).toEndWith("). Check the path, then try again.\n");
}, 20_000);

test("a cell that never ran exits 1 and says to run it first, in an open notebook and in one that isn't", async () => {
  const path = demo();
  const never = (cell: number): Result => ({ code: 1, out: "", err: `nb: Cell ${cell} has never run. Run it first, as with nb run ${path} --cell ${cell}.\n` });
  expect(await nb("out", path, "1")).toEqual(never(1));
  expect(existsSync(join(project, ".nb", "nb.db"))).toBe(false); // a session would have made it
  await runCells(path, "1");
  expect(await nb("out", path, "5")).toEqual(never(5));
  expect(await nb("out", path, "5", "--to", join(project, "fig.png"))).toEqual(never(5));
}, 20_000);

test("a running cell prints its outputs so far and says it runs, and --to refuses it until it ends", async () => {
  const go = join(project, "go");
  const path = notebook(`import os, time\nprint('start', flush=True)\nwhile not os.path.exists(${JSON.stringify(go)}): time.sleep(0.05)\nprint('end')\nclass Svg:\n    def _repr_svg_(self): return ${JSON.stringify(SVG)}\nSvg()`);
  writeFileSync(go, "");
  await runCells(path, "1"); // so an SVG from an earlier run is stored
  rmSync(go);
  const running = spawnNb(root, ["run", path, "--cell", "1"]);
  const stdout = running.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let printed = "";
  while (!printed.includes("start\n")) {
    const { value, done } = await stdout.read();
    if (done) throw new Error(`nb run ended before the cell printed start: ${printed}`);
    printed += value;
  }

  expect(await nb("out", path, "1")).toEqual({ code: 0, out: "start\n", err: "nb: Cell 1 is still running. It may show more when it ends.\n" });
  const svg = join(project, "fig.svg");
  expect(await nb("out", path, "1", "--to", svg)).toEqual({ code: 1, out: "", err: "nb: Cell 1 is still running. Try again when it ends.\n" });
  expect(existsSync(svg)).toBe(false);

  writeFileSync(go, "");
  for (let chunk = await stdout.read(); !chunk.done; chunk = await stdout.read()) printed += chunk.value;
  expect(await running.exited).toBe(0);
  expect(await nb("out", path, "1")).toEqual({ code: 0, out: printed, err: "" });
  expect(await nb("out", path, "1", "--to", svg)).toEqual({ code: 0, out: "", err: "" });
  expect(readFileSync(svg)).toEqual(Buffer.from(SVG));
}, 30_000);

test("a command that can't be run says why", async () => {
  const path = notebook(" name=load\nx = 1");
  const usage = 'nb: "nb out" takes one notebook and one cell. Run nb out <file> <cell> [--to <path>].\n';
  expect(await nb("out")).toEqual({ code: 1, out: "", err: usage });
  expect(await nb("out", path)).toEqual({ code: 1, out: "", err: usage });
  expect(await nb("out", path, "1", "2")).toEqual({ code: 1, out: "", err: usage });
  expect(await nb("out", path, "nope")).toEqual({
    code: 1,
    out: "",
    err: "nb: There is no cell nope. The notebook has 1 code cell. Their names are load. Give a number from 1, not counting markdown cells, or a name.\n",
  });
  expect(await nb("out", join(project, "missing.nb.py"), "1")).toMatchObject({ code: 1, out: "", err: expect.stringContaining("missing.nb.py could not be opened") });
  expect((await nb("--help")).out).toContain("nb out <file> <cell> [--to <path>]");
});

// The value is sent before the figures, so the figure is the last PNG.
test.skipIf(!hasDeps)("--to writes the last output of its type, as a pin takes the last figure", async () => {
  const path = notebook(`import matplotlib.pyplot as plt\nplt.plot([1, 2])\nclass Png:\n    def _repr_png_(self): return bytes(${JSON.stringify(PNG)})\nPng()`);
  await runCells(path, "1");
  const png = join(project, "fig.png");
  expect(await nb("out", path, "1", "--to", png)).toEqual({ code: 0, out: "", err: "" });
  const written = readFileSync(png);
  expect(written).not.toEqual(Buffer.from(PNG));
  expect(storedBlob(project, written)).toEqual(written);
}, 20_000);

test.skipIf(!hasDeps)("--to of a frame's CSV says when nb stored only part of the frame, and how to write all of it", async () => {
  const path = notebook(
    "import pandas as pd\npd.DataFrame({'a': range(3)})",
    "pd.DataFrame({'a': range(1001)})",
    "pd.DataFrame([range(101)])",
    "pd.DataFrame({'s': ['y' * 3000] * 500})",
    "pd.DataFrame({'s': ['y' * 300_000]})",
  );
  await runCells(path, "1", "2", "3", "4", "5");
  const notice = (csv: string, part: string): string =>
    `nb: ${csv} holds only ${part}. To write all of it, add pin=<path>.csv to the cell's # %% line, then run the cell.\n`;

  const small = join(project, "small.csv");
  expect(await nb("out", path, "1", "--to", small)).toEqual({ code: 0, out: "", err: "" });
  expect(readFileSync(small, "utf8")).toBe(",a\n0,0\n1,1\n2,2\n");
  const long = join(project, "long.csv");
  expect(await nb("out", path, "2", "--to", long)).toEqual({ code: 0, out: "", err: notice(long, "the first 1,000 of 1,001 rows") });
  expect(readFileSync(long, "utf8").split("\n")).toHaveLength(1 + 1000 + 1); // the header, the rows, and "" after the last
  expect(await nb("out", path, "2", "--to", join(project, "long.html"))).toEqual({ code: 0, out: "", err: "" }); // pandas' own HTML, not cut by nb
  const wide = join(project, "wide.csv");
  expect(await nb("out", path, "3", "--to", wide)).toEqual({ code: 0, out: "", err: notice(wide, "the first 100 of 101 columns") });
  expect(readFileSync(wide, "utf8").split("\n")[0]!.split(",")).toHaveLength(1 + 100); // the index, then the columns
  // 87 rows of 3,000 characters fit in 256 KiB.
  const heavy = join(project, "heavy.csv");
  expect(await nb("out", path, "4", "--to", heavy)).toEqual({ code: 0, out: "", err: notice(heavy, "the first 87 of 500 rows") });
  expect(readFileSync(heavy, "utf8").split("\n")).toHaveLength(1 + 87 + 1);
  const huge = join(project, "huge.csv");
  expect(await nb("out", path, "5", "--to", huge)).toEqual({ code: 0, out: "", err: notice(huge, "the header, not its 1 row") });
  expect(readFileSync(huge, "utf8")).toBe(",s\n");
}, 60_000);

// It runs where pandas and matplotlib are installed (set NB_TEST_PYTHON to such a python). The kernel stores a
// figure as a PNG, so the plot is written to fig.png, and fig.svg names png.
test.skipIf(!hasDeps)("iris: the plot is written byte for byte as stored, another type names png, and before a run it says to run", async () => {
  const iris = join(root, "iris");
  cpSync(join(REPO, "examples", "iris"), iris, { recursive: true, filter: (path) => !/\/\.(venv|nb)$/.test(path) });
  useTestPython(iris);
  expect(await nbIn(iris, "out", "iris.nb.py", "3")).toEqual({
    code: 1,
    out: "",
    err: "nb: Cell 3 has never run. Run it first, as with nb run iris.nb.py --cell 3.\n",
  });
  expect((await nbIn(iris, "run", "iris.nb.py")).code).toBe(0);

  expect(await nbIn(iris, "out", "iris.nb.py", "3", "--to", "fig.png")).toEqual({ code: 0, out: "", err: "" });
  const png = readFileSync(join(iris, "fig.png"));
  expect(png.subarray(0, 8)).toEqual(Buffer.from(PNG.slice(0, 8)));
  expect(storedBlob(iris, png)).toEqual(png);

  expect(await nbIn(iris, "out", "iris.nb.py", "3", "--to", "fig.svg")).toEqual({
    code: 1,
    out: "",
    err: "nb: Cell 3 has no svg output. It has png. Give --to a path that ends in one of them.\n",
  });
  expect(existsSync(join(iris, "fig.svg"))).toBe(false);
}, 120_000);
