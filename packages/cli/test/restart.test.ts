// Drives the real `nb restart` command, and `nb run` and `nb status` around an edited project module. The tests share
// one server, which the first command starts, and each has its own project.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CellStatus } from "../src/status.ts";

const REPO = resolve(import.meta.dir, "../../..");
const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
const RESTARTED = "The kernel was restarted, so variables and imports from earlier runs are gone.\n";
const OLD_CODE = "nb: Cell 1: helper.py changed after the kernel imported it, so this run used the old code. Restart the kernel, then run the cell again.\n";

let root: string;
let project: string;
let projects = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-restart-")));
});

afterAll(async () => {
  await nb("server", "stop");
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  project = join(root, `project-${++projects}`);
  mkdirSync(join(project, ".venv", "bin"), { recursive: true });
  writeFileSync(join(project, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(project, "pyproject.toml"), "");
});

interface Result {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

async function nb(...args: string[]): Promise<Result> {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  const env = { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" };
  const child = Bun.spawn([...NB, ...args], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: child.exitCode, out, err };
}

async function cells(): Promise<CellStatus[]> {
  const { code, out, err } = await nb("status", "demo.nb.py", "--json");
  expect({ code, err }).toEqual({ code: 0, err: "" });
  return out.trimEnd().split("\n").map((line) => JSON.parse(line) as CellStatus);
}

const freshness = async (): Promise<(string | null)[]> => (await cells()).map((cell) => cell.freshness);

test("an edited module marks its importer and the cells below stale, a run says to restart, and nb restart reads it again", async () => {
  writeFileSync(join(project, "helper.py"), "answer = 1\n");
  writeFileSync(join(project, "demo.nb.py"), "# %%\nimport helper\nprint(helper.answer)\n\n# %%\nx = 1\n");
  expect(await nb("run", "demo.nb.py")).toEqual({ code: 0, out: "1\n", err: "" });
  const before = await cells();
  expect(before.map((cell) => cell.freshness)).toEqual(["fresh", "fresh"]);

  writeFileSync(join(project, "helper.py"), "answer = 22\n"); // a new size, as a .pyc of the same size and second would be trusted
  let after = await cells();
  while (after[0]?.freshness !== "stale") after = await cells();
  expect(after).toEqual(before.map((cell) => ({ ...cell, freshness: "stale" })));

  expect(await nb("run", "demo.nb.py")).toEqual({ code: 0, out: "1\n", err: OLD_CODE });
  expect((await freshness())[0]).toBe("stale");

  expect(await nb("restart", "demo.nb.py")).toEqual({ code: 0, out: RESTARTED, err: "" });
  expect(await nb("run", "demo.nb.py")).toEqual({ code: 0, out: "22\n", err: "" });
  expect(await freshness()).toEqual(["fresh", "fresh"]);
}, 30_000);

test("a deleted module leaves its importer stale, and a run says to restart", async () => {
  writeFileSync(join(project, "helper.py"), "answer = 1\n");
  writeFileSync(join(project, "demo.nb.py"), "# %%\nimport helper\nprint(helper.answer)\n\n# %%\nx = 1\n");
  expect(await nb("run", "demo.nb.py")).toEqual({ code: 0, out: "1\n", err: "" });
  rmSync(join(project, "helper.py"));
  expect(await nb("run", "demo.nb.py")).toEqual({ code: 0, out: "1\n", err: OLD_CODE });
  expect((await freshness())[0]).toBe("stale");
}, 30_000);

test("a notebook without a kernel gets none", async () => {
  writeFileSync(join(project, "a.nb.py"), "# %%\nx = 1\n");
  expect(await nb("restart", "a.nb.py")).toEqual({ code: 0, out: "No kernel runs for a.nb.py. Its next run starts a fresh one.\n", err: "" });
  expect(existsSync(join(project, ".nb"))).toBe(false);
});

test("a restart that can't start Python exits 1 with the reason", async () => {
  writeFileSync(join(project, "demo.nb.py"), "# %%\nx = 1\n");
  expect(await nb("run", "demo.nb.py")).toEqual({ code: 0, out: "", err: "" });
  const pythonFile = join(project, ".venv", "bin", "python");
  chmodSync(pythonFile, 0o644);
  try {
    const { code, out, err } = await nb("restart", "demo.nb.py");
    expect({ code, out }).toEqual({ code: 1, out: "" });
    expect(err).toStartWith("nb: ");
    expect(err).toContain("Check the project's Python");
  } finally {
    chmodSync(pythonFile, 0o755);
  }
}, 20_000);

test("usage", async () => {
  const help = (await nb("--help")).out;
  expect(help).toContain("nb restart <file>");
  expect(help).toContain("nb interrupt <file>");
  for (const command of ["restart", "interrupt"]) {
    const usage = { code: 1, out: "", err: `nb: "nb ${command}" takes one notebook. Run nb ${command} <file>.\n` };
    expect(await nb(command)).toEqual(usage);
    expect(await nb(command, "a.nb.py", "b.nb.py")).toEqual(usage);
  }
});
