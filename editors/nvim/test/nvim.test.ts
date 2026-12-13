// The Neovim plugin, driven by `nvim --headless` through harness.lua. The tests share one server, which the first
// command starts, and each has its own project. They skip unless nvim 0.10 or newer is on PATH.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../..");
const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const HARNESS = join(import.meta.dir, "harness.lua");
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
const hasDeps = python !== null && Bun.spawnSync([python, "-c", "import pandas, matplotlib"]).exitCode === 0;
const nvim = Bun.which("nvim");
// Neovim writes nvim.log to the working folder when it can't write its state folder, as in a sandbox.
const probe = nvim === null ? null : Bun.spawnSync([nvim, "--version"], { env: { ...process.env, NVIM_LOG_FILE: devNull } });
const version = probe === null ? null : /NVIM v(\d+)\.(\d+)/.exec(probe.stdout.toString());
const hasNvim = version !== null && (Number(version[1]) > 0 || Number(version[2]) >= 10);

const NO_CELL = "nb: The cursor is not in a code cell. Move it into one, then try again.";
const UNMATCHED = "nb: nb's copy of this notebook differs from the file, so the cell under the cursor is unknown. Run :write, then try again.";
const DIFFERS =
  "nb: This buffer differs from the file, so the cell under the cursor is unknown. Run :write to save it, or :edit to load the file, then try again.";
const NOT_FOUND = 'nb: nb was not found. Put it on your PATH, or pass its path as cmd to require("nb").setup().';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let root: string;
let project: string;
let projects = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-nvim-")));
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

function env(): Record<string, string | undefined> {
  return { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0" };
}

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

function nb(...args: string[]): Promise<Result> {
  const child = Bun.spawn([...NB, ...args], { cwd: root, env: env(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return output.then(([out, err]) => ({ code: child.exitCode, out, err }));
}

interface Sign {
  readonly line: number;
  readonly text: string;
  readonly hl: string;
}

/** What harness.lua prints: the chunk's result, and what was left on screen, notified and opened at the end. */
interface Seen {
  readonly result: unknown;
  readonly floats: string[][];
  readonly signs: Sign[];
  readonly notes: { readonly msg: string; readonly level: string }[];
  readonly opened: { readonly path: string; readonly copy: string }[];
}

/** Run a chunk of Lua in Neovim with the plugin set up to call `cmd`, in the test's project folder. */
async function inNvim(chunk: string, cmd: readonly string[] = NB): Promise<Seen> {
  const args = ["--headless", "--clean", "-n", "--cmd", `set rtp^=${join(REPO, "editors/nvim")}`, "-l", HARNESS, JSON.stringify(cmd), chunk];
  const child = Bun.spawn([nvim ?? "nvim", ...args], { cwd: project, env: env(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (child.exitCode !== 0) throw new Error(`nvim exited with ${child.exitCode}: ${err}`);
  return JSON.parse(out) as Seen;
}

/** Write a notebook of these cells, given without their `# %%`, and return its path. */
function notebook(...cells: string[]): string {
  const path = join(project, "demo.nb.py");
  writeFileSync(path, cells.map((cell) => `# %%${cell.startsWith(" ") ? "" : "\n"}${cell}\n`).join("\n"));
  return path;
}

/** Copy iris into the test's project, keeping its .venv, and return the notebook's path. */
function iris(): string {
  cpSync(join(REPO, "examples", "iris"), project, { recursive: true, filter: (path) => !/\/\.(venv|nb)$/.test(path) });
  return join(project, "iris.nb.py");
}

const stale = (line: number): Sign => ({ line, text: "◆", hl: "NbStale" });
const order = (line: number): Sign => ({ line, text: "◇", hl: "NbOrder" });

/** Cells 1 and 2 ran, then cell 1 changed on disk: cell 1 is stale, cell 2 out of order, and code cell 3 never ran. */
async function staleAndOrder(): Promise<string> {
  const path = notebook("x = 1", "y = x + 1", " [md]\n# Notes", "z = 3");
  expect((await nb("run", path, "--cell", "1")).code).toBe(0);
  expect((await nb("run", path, "--cell", "2")).code).toBe(0);
  writeFileSync(path, readFileSync(path, "utf8").replace("x = 1", "x = 2"));
  return path;
}

test.skipIf(!hasNvim)("opening a notebook shows stale and order signs on marker lines, and writing it refreshes them", async () => {
  await staleAndOrder();
  const seen = await inNvim(`
    vim.cmd.edit("demo.nb.py")
    wait(idle)
    local opened = signs()
    vim.api.nvim_buf_set_lines(0, 4, 5, false, { "y = x + 3" })
    vim.cmd.write()
    local link = function(name) return vim.api.nvim_get_hl(0, { name = name }).link end
    return { opened, link("NbStale"), link("NbOrder") }
  `);
  expect(seen.result).toEqual([[stale(1), order(4)], "DiagnosticWarn", "DiagnosticInfo"]);
  expect(seen.signs).toEqual([stale(1), stale(4)]);
  expect(seen.notes).toEqual([]);
}, 30_000);

// It runs where pandas and matplotlib are installed (set NB_TEST_PYTHON to such a python).
test.skipIf(!hasNvim || !hasDeps)("iris: :NbRun runs the cell under the cursor and its output shows in a float", async () => {
  const path = iris();
  expect((await nb("run", path, "--cell", "1")).code).toBe(0);
  const seen = await inNvim(`
    vim.cmd.edit("iris.nb.py")
    wait(idle)
    return at(10, "NbRun")
  `);
  const [float] = seen.result as string[][];
  expect(float).toContainEqual(expect.stringContaining("sepal_length  sepal_width  petal_length  petal_width"));
  expect(float).toContainEqual(expect.stringMatching(/^setosa/));
  expect(seen.notes.filter((n) => n.level === "ERROR")).toEqual([]);
}, 120_000);

test.skipIf(!hasNvim)("the cell under the cursor is the one whose lines hold it: marker, code or the blank line below", async () => {
  notebook('print("one")', 'print("two")');
  const seen = await inNvim(`
    vim.cmd.edit("demo.nb.py")
    wait(idle)
    return { at(1, "NbRun"), at(2, "NbRun"), at(3, "NbRun"), at(4, "NbRun") }
  `);
  expect(seen.result).toEqual([[["one"]], [["one"]], [["one"]], [["two"]]]);
}, 60_000);

test.skipIf(!hasNvim)("the float shows printed text, values, a traceback, and (no output)", async () => {
  notebook('print("a")\n"b"', "1 / 0", "x = 1", 'print()\nprint("")');
  const seen = await inNvim(`
    vim.cmd.edit("demo.nb.py")
    wait(idle)
    return { at(2, "NbRun"), at(6, "NbRun"), at(9, "NbRun"), at(12, "NbRun") }
  `);
  const [printed, failed, nothing, blank] = seen.result as string[][][];
  expect(printed).toEqual([["a", "'b'"]]);
  expect(failed).toHaveLength(1);
  expect(failed?.[0]).toContainEqual("Traceback (most recent call last):");
  expect(failed?.[0]).toContainEqual(expect.stringContaining("ZeroDivisionError: division by zero"));
  expect(nothing).toEqual([["(no output)"]]);
  expect(blank).toEqual([["(no output)"]]);
}, 60_000);

test.skipIf(!hasNvim || !hasDeps)("iris: a figure shows as a line in the float, and :NbPlot opens its PNG", async () => {
  const path = iris();
  expect((await nb("run", path, "--cell", "1")).code).toBe(0);
  expect((await nb("run", path, "--cell", "2")).code).toBe(0);
  const seen = await inNvim(`
    vim.cmd.edit("iris.nb.py")
    wait(idle)
    local float = at(13, "NbRun")
    at(13, "NbPlot")
    return float
  `);
  expect(seen.result).toEqual([["[figure: :NbPlot opens it]"]]);
  expect(seen.opened).toHaveLength(1);
  const [opened] = seen.opened;
  expect(opened?.path).toEndWith(".png");
  const bytes = readFileSync(opened?.copy ?? "");
  expect(bytes.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  expect(readFileSync(join(project, ".nb", "blobs", new Bun.CryptoHasher("sha256").update(bytes).digest("hex")))).toEqual(bytes);
  expect(seen.notes.filter((n) => n.level === "ERROR")).toEqual([]);
}, 120_000);

test.skipIf(!hasNvim)(":NbRun saves a modified buffer first", async () => {
  const path = notebook('print("one")', 'print("two")');
  const seen = await inNvim(`
    vim.cmd.edit("demo.nb.py")
    wait(idle)
    vim.api.nvim_buf_set_lines(0, 4, 5, false, { 'print("changed")' })
    return at(5, "NbRun")
  `);
  expect(seen.result).toEqual([["changed"]]);
  expect(readFileSync(path, "utf8")).toContain('print("changed")');
}, 30_000);

test.skipIf(!hasNvim)(":NbRun refreshes the signs", async () => {
  await staleAndOrder();
  const seen = await inNvim(`
    vim.cmd.edit("demo.nb.py")
    wait(idle)
    local opened = signs()
    at(2, "NbRun")
    return opened
  `);
  expect(seen.result).toEqual([stale(1), order(4)]);
  expect(seen.signs).toEqual([order(4)]);
}, 30_000);

test.skipIf(!hasNvim)("the cursor in a markdown cell runs nothing and says to move it", async () => {
  const path = notebook("x = 1", " [md]\n# Notes", "y = 2");
  writeFileSync(join(project, "notes.nb.py"), "# %% [md]\n# Only prose\n");
  const seen = await inNvim(`
    vim.cmd.edit("demo.nb.py")
    wait(idle)
    local shown = { at(5, "NbRun"), at(5, "NbPlot") }
    vim.cmd.edit("notes.nb.py")
    wait(idle)
    table.insert(shown, at(2, "NbRun"))
    return shown
  `);
  expect(seen.result).toEqual([[], [], []]);
  expect(seen.notes).toEqual([
    { msg: NO_CELL, level: "ERROR" },
    { msg: NO_CELL, level: "ERROR" },
    { msg: NO_CELL, level: "ERROR" },
  ]);
  expect(seen.opened).toEqual([]);
  const status = await nb("status", path, "--json");
  expect(status.code).toBe(0);
  const cells = status.out.trimEnd().split("\n").map((line) => JSON.parse(line) as { freshness: unknown });
  expect(cells.map((c) => c.freshness)).toEqual([null, null]);
}, 30_000);

test.skipIf(!hasNvim)("lines nb can't match place no signs, run nothing and say to write", async () => {
  const path = notebook("x = 1", "y = 2");
  const log = join(project, "argv.log");
  const cell = (number: number, freshness: string): string =>
    JSON.stringify({ number, name: null, startLine: null, endLine: null, firstLine: "x = 1", freshness, status: "ok", outputLine: "" });
  const stub = join(project, "stub-nb");
  writeFileSync(stub, `#!/bin/sh\necho "$*" >> '${log}'\nif [ "$1" = status ]; then printf '%s\\n' '${cell(1, "stale")}' '${cell(2, "order")}'; fi\n`, { mode: 0o755 });
  const seen = await inNvim(
    `
    vim.cmd.edit("demo.nb.py")
    wait(idle)
    return { at(2, "NbRun"), at(5, "NbPlot") }
  `,
    [stub],
  );
  expect(seen.result).toEqual([[], []]);
  expect(seen.signs).toEqual([]);
  expect(seen.notes).toEqual([
    { msg: UNMATCHED, level: "ERROR" },
    { msg: UNMATCHED, level: "ERROR" },
  ]);
  expect(seen.opened).toEqual([]);
  expect(readFileSync(log, "utf8")).toBe(`status ${path} --json\n`.repeat(3));
}, 30_000);

// Each time the cursor is in cell "B", but that line of the file is in cell "A", so nb would plot or run "A".
test.skipIf(!hasNvim)("a buffer that differs from its file runs nothing and says to write or load it", async () => {
  notebook('"A"\n\n\n', '"B"');
  const seen = await inNvim(`
    vim.cmd.edit("demo.nb.py")
    wait(idle)
    vim.api.nvim_buf_set_lines(0, 2, 5, false, {})
    local plotted = at(4, "NbPlot")
    vim.cmd.edit({ bang = true })
    wait(idle)
    vim.fn.writefile(vim.list_extend({ "# %%", "print(0)", "" }, vim.fn.readfile("demo.nb.py")), "demo.nb.py")
    return { plotted, at(8, "NbRun") }
  `);
  expect(seen.result).toEqual([[], []]);
  expect(seen.opened).toEqual([]);
  expect(seen.notes).toEqual([
    { msg: DIFFERS, level: "ERROR" },
    { msg: DIFFERS, level: "ERROR" },
  ]);
}, 30_000);

test.skipIf(!hasNvim)("nb's errors show as errors, and a run's notices as warnings", async () => {
  notebook("1 / 0", ' pin="b.svg"\nx = 1');
  const seen = await inNvim(`
    vim.cmd.edit("demo.nb.py")
    wait(idle)
    return { at(2, "NbPlot"), at(2, "NbRun"), at(5, "NbRun") }
  `);
  const [plotted, failed, pinned] = seen.result as string[][][];
  expect(plotted).toEqual([]);
  expect(seen.opened).toEqual([]);
  expect(failed?.[0]).toContainEqual(expect.stringContaining("ZeroDivisionError: division by zero"));
  expect(pinned).toEqual([["(no output)"]]);
  const errors = seen.notes.filter((n) => n.level === "ERROR");
  const warnings = seen.notes.filter((n) => n.level === "WARN");
  expect(errors).toEqual([{ msg: expect.stringContaining("has never run"), level: "ERROR" }]);
  expect(warnings).toEqual([
    { msg: expect.stringContaining("failed"), level: "WARN" },
    { msg: expect.stringContaining("b.svg was not written"), level: "WARN" },
  ]);
}, 60_000);

test.skipIf(!hasNvim)("a missing nb says how to point the plugin at it", async () => {
  notebook("x = 1");
  const seen = await inNvim(
    `
    vim.cmd.edit("demo.nb.py")
    return "ended"
  `,
    [join(root, "no-such-nb")],
  );
  expect(seen.result).toBe("ended");
  expect(seen.notes).toEqual([{ msg: NOT_FOUND, level: "ERROR" }]);
});
