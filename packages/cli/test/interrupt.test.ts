// Drives the real `nb interrupt` command against cells that a killed `nb run` left running. The tests share one server,
// which the first command starts, and each has its own project.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CellStatus } from "../src/status.ts";

const REPO = resolve(import.meta.dir, "../../..");
const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
/** Python that makes the file `started`, late enough for `nb run` to have seen its run start. */
const STARTED = "import time; time.sleep(0.3); open('started', 'w').close()";

let root: string;
let project: string;
let projects = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-interrupt-")));
});

afterAll(async () => {
  await start(["server", "stop"]).result;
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

function start(args: string[]): { child: Bun.Subprocess<"ignore", "pipe", "pipe">; result: Promise<Result> } {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  const env = { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" };
  const child = Bun.spawn([...NB, ...args], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { child, result: output.then(([out, err]) => ({ code: child.exitCode, out, err })) };
}

const nb = (...args: string[]): Promise<Result> => start(args).result;

async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await Bun.sleep(10);
}

/** Start `nb run` on a notebook of these cells and SIGKILL it once its first cell made the file `started`. */
async function leaveRunning(...cells: string[]): Promise<void> {
  writeFileSync(join(project, "demo.nb.py"), cells.map((cell) => `# %%\n${cell}\n`).join("\n"));
  const { child } = start(["run", "demo.nb.py"]);
  await until(() => existsSync(join(project, "started")));
  child.kill("SIGKILL");
  await child.exited;
}

async function statuses(): Promise<CellStatus["status"][]> {
  const { code, out, err } = await nb("status", "demo.nb.py", "--json");
  expect({ code, err }).toEqual({ code: 0, err: "" });
  return out.trimEnd().split("\n").map((line) => (JSON.parse(line) as CellStatus).status);
}

test("it stops a while True cell left by a killed nb run", async () => {
  await leaveRunning(`${STARTED}\nwhile True: pass`, "print('next')");
  expect(await nb("interrupt", "demo.nb.py")).toEqual({ code: 0, out: "", err: "" });
  expect((await statuses())[0]).toBe("interrupted");
  expect(await nb("run", "demo.nb.py", "--cell", "2")).toEqual({ code: 0, out: "next\n", err: "" });
}, 20_000);

test("with nothing running it says so and opens nothing", async () => {
  writeFileSync(join(project, "a.nb.py"), "# %%\nx = 1\n");
  const nothing = { code: 0, out: "Nothing is running in a.nb.py.\n", err: "" };
  expect(await nb("interrupt", "a.nb.py")).toEqual(nothing);
  expect(existsSync(join(project, ".nb"))).toBe(false);
  expect(await nb("run", "a.nb.py")).toEqual({ code: 0, out: "", err: "" });
  expect(await nb("interrupt", "a.nb.py")).toEqual(nothing);
}, 20_000);

test("a cell that catches the interrupt gets the advice to restart, and a restart stops it", async () => {
  await leaveRunning(`while True:\n    try:\n        ${STARTED}\n        while True: pass\n    except KeyboardInterrupt: pass`);
  const began = performance.now();
  const result = await nb("interrupt", "demo.nb.py");
  const took = performance.now() - began;
  expect(result).toEqual({
    code: 1,
    out: "",
    err: 'nb: The running cell did not stop within 5 s, so it may catch KeyboardInterrupt. Run "nb restart demo.nb.py" to stop it. This loses the kernel\'s variables.\n',
  });
  expect(took).toBeGreaterThanOrEqual(5000);
  expect(took).toBeLessThanOrEqual(10_000);
  expect((await nb("restart", "demo.nb.py")).code).toBe(0);
  expect(await statuses()).toEqual(["interrupted"]);
}, 20_000);
