// `nb status`. First the line that a cell's outputs show, then the real command. Its tests share
// one server, which the first command starts, and each has its own project.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Output, ServerBroadcast } from "@nb/protocol";
import { readServerInfo } from "@nb/server/state";
import { FakeClient } from "../../server/test/fixtures/fake-client.ts";
import type { CodeCell } from "../src/run.ts";
import { codeLines, outputLine } from "../src/status.ts";

const REPO = resolve(import.meta.dir, "../../..");
const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
const hasDeps = python !== null && Bun.spawnSync([python, "-c", "import pandas, matplotlib"]).exitCode === 0;

// ── the line that outputs show ───────────────────────────────────────────────

const stdout = (text: string): Output => ({ kind: "stream", name: "stdout", text });
const stderr = (text: string): Output => ({ kind: "stream", name: "stderr", text });
const result = (text: string): Output => ({ kind: "result", data: [{ mime: "text/plain", text }] });
const error = (ename: string, evalue: string): Output => ({ kind: "error", ename, evalue, traceback: ["Traceback (most recent call last):\n", `${ename}: ${evalue}\n`] });
const noBlob = (): Promise<Uint8Array> => Promise.reject(new Error("no blob"));

test.each<[what: string, outputs: Output[], line: string]>([
  ["no output", [], ""],
  ["printed text", [stdout("loaded\nmore\n")], "loaded"],
  ["text printed in parts", [stdout("lo"), stdout("aded\n")], "loaded"],
  ["blank lines, then indented text", [stdout("\n  \n  indented  \n")], "indented"],
  ["a progress bar's last frame, without colour", [stdout("\u001b[32m10%\r100%\u001b[0m\n")], "100%"],
  ["a warning before the value", [stderr("UserWarning: old\n"), result("42")], "UserWarning: old"],
  ["a value after blank text", [stdout("\n"), result("42")], "42"],
  ["an error, by its type and message", [stdout(""), error("ZeroDivisionError", "division by zero")], "ZeroDivisionError: division by zero"],
  ["an error without a message", [error("KeyboardInterrupt", "")], "KeyboardInterrupt"],
  ["an error with a message of many lines", [error("ValueError", "first\nsecond")], "ValueError: first"],
  ["a figure, which has no text", [{ kind: "display", data: [{ mime: "image/png", blob: "a".repeat(64) }] }], "Figure"],
  ["a line longer than 60, cut between characters", [stdout(`${"x".repeat(58)}😀😀😀\n`)], `${"x".repeat(58)}😀…`],
])("%s", async (_what, outputs, line) => {
  expect(await outputLine(outputs, noBlob)).toBe(line);
});

test("a value too long for a message is read from its blob", async () => {
  const outputs: Output[] = [{ kind: "result", data: [{ mime: "text/plain", blob: "b".repeat(64) }] }];
  expect(await outputLine(outputs, async (hash) => new TextEncoder().encode(`from ${hash.slice(0, 2)}\n`))).toBe("from bb");
});

// ── the lines of code cells ──────────────────────────────────────────────────

const LINES_FILE = "import os\n\n# %% [md]\n# Notes\n\n# %% name=load\nx = 1\n\n# %%\ny = 2\n";
const codeCell = (number: number, source: string): CodeCell => ({ id: `c${number}`, number, name: null, skip: false, source });

test("codeLines: a code cell's lines come from the file, and markdown cells are skipped", () => {
  expect(codeLines(LINES_FILE, [codeCell(1, "import os\n"), codeCell(2, "x = 1\n"), codeCell(3, "y = 2\n")])).toEqual([
    { first: 1, last: 2 },
    { first: 6, last: 8 },
    { first: 9, last: 10 },
  ]);
});

test("codeLines: lines are null when the file's code cells differ from the session's", () => {
  const cells = [codeCell(1, "import os\n"), codeCell(2, "x = 1\n"), codeCell(3, "y = 2\n")];
  expect(codeLines(LINES_FILE, [...cells, codeCell(4, "z = 3\n")])).toBeNull();
  expect(codeLines(LINES_FILE, cells.slice(0, 2))).toBeNull();
  expect(codeLines(LINES_FILE, [codeCell(1, "import os\n"), codeCell(2, "x = 2\n"), codeCell(3, "y = 2\n")])).toBeNull();
});

// ── the command ──────────────────────────────────────────────────────────────

let root: string;
let project: string;
let projects = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-status-")));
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

function nb(...args: string[]): Promise<Result> {
  const child = Bun.spawn([...NB, ...args], {
    cwd: root,
    env: { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return output.then(([out, err]) => ({ code: child.exitCode, out, err }));
}

/** Write a notebook of these cells, given without their `# %%`, and return its path. */
function notebook(...cells: string[]): string {
  const path = join(project, "demo.nb.py");
  writeFileSync(path, cells.map((cell) => `# %%${cell.startsWith(" ") ? "" : "\n"}${cell}\n`).join("\n"));
  return path;
}

async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await Bun.sleep(10);
}

function recordedRuns(dir: string): number {
  const db = new Database(join(dir, ".nb", "nb.db"), { readonly: true });
  const { length } = db.query("SELECT seq FROM runs").all();
  db.close();
  return length;
}

/** The objects that `nb status --json` printed, one per line. */
function parsed(out: string): unknown[] {
  expect(out).toEndWith("\n");
  return out.slice(0, -1).split("\n").map((line) => JSON.parse(line) as unknown);
}

/** Edit the `index`-th cell of a notebook from another client, as a browser tab does. */
async function editInTab(dir: string, path: string, index: number, source: string): Promise<void> {
  const info = await readServerInfo(join(root, "state", "nb"));
  const tab = new FakeClient();
  const snapshot = tab.next((m) => m.type === "snapshot");
  const url = `ws://127.0.0.1:${info?.port}/ws?${new URLSearchParams({ project: dir, path })}`;
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${info?.token}` } } as unknown as string[]);
  ws.onmessage = (event) => tab.send(JSON.parse(String(event.data)) as ServerBroadcast);
  const cells = await snapshot;
  if (cells.type !== "snapshot") throw new Error("no snapshot");
  const cellId = cells.cells[index]?.id ?? "";
  const edited = tab.next((m) => m.type === "cellEdited" && m.cellId === cellId);
  ws.send(JSON.stringify({ type: "edit", cellId, source, version: cells.version }));
  await edited;
  ws.close();
}

test("each code cell shows its number, name, first line, freshness, status and first output line, and nothing runs", async () => {
  const path = notebook(
    " [md]\n# # Title",
    " name=load\nx = 1\nprint('loaded')",
    "\n# sums\ny = x + 1\ny",
    "1 / 0",
    "z = 3",
  );
  expect((await nb("run", path, "--cell", "1")).code).toBe(0);
  expect((await nb("run", path, "--cell", "2")).code).toBe(0);
  expect((await nb("run", path, "--cell", "3")).code).toBe(1);
  expect((await nb("run", path, "--cell", "load")).code).toBe(0); // so the cells below it are out of order
  const text = readFileSync(path, "utf8");
  const runs = recordedRuns(project);

  expect(await nb("status", path)).toEqual({
    code: 0,
    out: [
      "1  load  x = 1   fresh      ok     loaded",
      "2        # sums  order      ok     2",
      "3        1 / 0   order      error  ZeroDivisionError: division by zero",
      "4        z = 3   never run",
      "",
    ].join("\n"),
    err: "",
  });
  const json = await nb("status", path, "--json");
  expect({ code: json.code, err: json.err }).toEqual({ code: 0, err: "" });
  expect(parsed(json.out)).toEqual([
    { number: 1, name: "load", startLine: 4, endLine: 7, firstLine: "x = 1", freshness: "fresh", status: "ok", outputLine: "loaded" },
    { number: 2, name: null, startLine: 8, endLine: 13, firstLine: "# sums", freshness: "order", status: "ok", outputLine: "2" },
    { number: 3, name: null, startLine: 14, endLine: 16, firstLine: "1 / 0", freshness: "order", status: "error", outputLine: "ZeroDivisionError: division by zero" },
    { number: 4, name: null, startLine: 17, endLine: 18, firstLine: "z = 3", freshness: null, status: null, outputLine: null },
  ]);
  expect(recordedRuns(project)).toBe(runs);
  expect(readFileSync(path, "utf8")).toBe(text);
}, 20_000);

test("a cell that still runs shows `running` and what it has printed so far", async () => {
  const path = notebook("import os, time\nprint('waiting', flush=True)\nopen('started', 'w').close()\nwhile not os.path.exists('go'): time.sleep(0.01)");
  const run = nb("run", path);
  await until(() => existsSync(join(project, "started")));
  await Bun.sleep(100); // for its output to reach the server
  expect(parsed((await nb("status", path, "--json")).out)).toEqual([
    { number: 1, name: null, startLine: 1, endLine: 5, firstLine: "import os, time", freshness: "fresh", status: "running", outputLine: "waiting" },
  ]);
  writeFileSync(join(project, "go"), "");
  expect((await run).code).toBe(0);
}, 15_000);

test("a notebook that isn't open shows every cell as never run, and isn't opened", async () => {
  const path = notebook("print('a')", " name=plot skip\nprint('b')");
  expect(await nb("status", path)).toEqual({ code: 0, out: "1        print('a')  never run\n2  plot  print('b')  never run\n", err: "" });
  expect(existsSync(join(project, ".nb", "nb.db"))).toBe(false); // a session would have made it
});

test("columns line up as a terminal draws them, with wide and combining characters", async () => {
  const path = notebook("print('日本語')", "print('ab')", "print('e\u0301')");
  const { code, out, err } = await nb("status", path);
  expect({ code, err }).toEqual({ code: 0, err: "" });
  const lines = out.trimEnd().split("\n");
  // "1  " and `print('日本語')`, 15 columns wide, then two spaces
  expect(lines.map((line) => Bun.stringWidth(line.slice(0, line.indexOf("never run"))))).toEqual([20, 20, 20]);
});

test("a tab in a first line or output line shows as one space, and --json keeps it", async () => {
  const path = notebook("print('a\tb')", "print('ab')");
  expect((await nb("run", path)).code).toBe(0);
  const { code, out, err } = await nb("status", path);
  expect({ code, err }).toEqual({ code: 0, err: "" });
  expect(out).not.toContain("\t");
  const lines = out.trimEnd().split("\n");
  // "1  " and `print('a b')`, 12 columns wide, then two spaces
  expect(lines.map((line) => Bun.stringWidth(line.slice(0, line.indexOf("fresh"))))).toEqual([17, 17]);
  expect(parsed((await nb("status", path, "--json")).out)[0]).toMatchObject({ firstLine: "print('a\tb')", outputLine: "a\tb" });
}, 15_000);

test("a command that can't be run says why", async () => {
  const path = notebook("x = 1");
  const usage = '"nb status" takes one notebook. Run nb status <file> [--json].';
  expect(await nb("status")).toEqual({ code: 1, out: "", err: `nb: ${usage}\n` });
  expect(await nb("status", path, path)).toEqual({ code: 1, out: "", err: `nb: ${usage}\n` });
  expect(await nb("status", join(project, "missing.nb.py"))).toMatchObject({ code: 1, out: "", err: expect.stringContaining("missing.nb.py could not be opened") });
  expect((await nb("--help")).out).toContain("nb status <file> [--json]");
});

// It runs where pandas and matplotlib are installed (set NB_TEST_PYTHON to such a python).
test.skipIf(!hasDeps)("iris: two cells run, the second edited in a tab, show fresh and stale, and the third never ran", async () => {
  const iris = join(root, "iris");
  cpSync(join(REPO, "examples", "iris"), iris, { recursive: true, filter: (path) => !/\/\.(venv|nb)$/.test(path) });
  useTestPython(iris);
  const path = join(iris, "iris.nb.py");
  expect((await nb("run", path, "--cell", "1")).code).toBe(0);
  expect((await nb("run", path, "--cell", "2")).code).toBe(0);
  await editInTab(iris, "iris.nb.py", 2, 'df.groupby("species").median()\n');

  const { code, out, err } = await nb("status", path);
  expect({ code, err }).toEqual({ code: 0, err: "" });
  const header = "sepal_length  sepal_width  petal_length  petal_width"; // of the mean, which ran
  const scatter = 'fig = df.plot.scatter(x="petal_length", y="petal_width", lo…';
  expect(out).toBe(
    [
      "1  import pandas as pd                                           fresh      ok",
      `2  df.groupby("species").median()                                stale      ok  ${header}`,
      `3  ${scatter}  never run`,
      "",
    ].join("\n"),
  );

  const json = await nb("status", path, "--json");
  expect(parsed(json.out)).toEqual([
    { number: 1, name: null, startLine: 5, endLine: 8, firstLine: "import pandas as pd", freshness: "fresh", status: "ok", outputLine: "" },
    { number: 2, name: null, startLine: 9, endLine: 11, firstLine: 'df.groupby("species").median()', freshness: "stale", status: "ok", outputLine: header },
    { number: 3, name: null, startLine: 12, endLine: 13, firstLine: scatter, freshness: null, status: null, outputLine: null },
  ]);
}, 120_000);
