// Drives the real `nb new` command with a fake HOME and a fake uv, which the server it starts finds on PATH.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "@nb/format";

const NB = [process.execPath, resolve(import.meta.dir, "../src/main.ts")];

let root: string;
let scratch: string;
let log: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-new-")));
  scratch = join(root, "home", "nb-scratch");
  log = join(root, "log");
  mkdirSync(join(root, "home"));
  mkdirSync(join(root, "bin"));
});

afterEach(async () => {
  await nb(["server", "stop"]);
  rmSync(root, { recursive: true, force: true });
});

/** A uv that logs its arguments, makes the .venv if asked to, and else runs `install`. */
function fakeUv(install = ""): void {
  const create = `/bin/mkdir -p "$2/bin"; echo > "$2/bin/python"; exit`;
  writeFileSync(join(root, "bin", "uv"), `#!/bin/sh\necho "$*" >> '${log}'\n[ "$1" != venv ] || { ${create}; }\n${install}\n`, { mode: 0o755 });
}

const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

interface Result {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

async function nb(args: string[]): Promise<Result> {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  const env = { ...process.env, HOME: join(root, "home"), PATH: join(root, "bin"), XDG_STATE_HOME: join(root, "state"), TZ: "UTC", NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" };
  const child = Bun.spawn([...NB, ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: child.exitCode, out, err };
}

test("a named project gets numpy, pandas and matplotlib, and a notebook that imports them", async () => {
  fakeUv();
  const project = join(scratch, "iris");
  const notebook = join(project, "iris.nb.py");
  const venv = join(project, ".venv");
  const created = `Created ${notebook}. Open it with "cd ${project} && nb".\n`;
  expect(await nb(["new", "iris"])).toEqual({ code: 0, out: `Creating ${project} with numpy, pandas and matplotlib.\n${created}`, err: "" });
  expect(Bun.TOML.parse(readFileSync(join(project, "pyproject.toml"), "utf8"))).toEqual({
    project: { name: "scratch-iris", version: "0.1.0", dependencies: ["numpy", "pandas", "matplotlib"] },
  });
  expect(calls()).toEqual([`venv ${venv} --allow-existing`, `pip install --python ${join(venv, "bin", "python")} -r pyproject.toml`]);
  const { cells } = parse(readFileSync(notebook, "utf8"));
  expect(cells.map(({ kind, source }) => ({ kind, source }))).toEqual([
    { kind: "code", source: "import numpy as np\nimport pandas as pd\nimport matplotlib.pyplot as plt\n" },
  ]);
  // Only an open notebook starts a kernel and a database.
  expect(readdirSync(project).sort()).toEqual([".venv", "iris.nb.py", "pyproject.toml"]);
});

test("a project named for one of its packages is not named like it in pyproject.toml, as uv would leave that package out", async () => {
  fakeUv();
  expect((await nb(["new", "Pandas"])).code).toBe(0);
  const { project } = Bun.TOML.parse(readFileSync(join(scratch, "Pandas", "pyproject.toml"), "utf8")) as { project: { name: string; dependencies: string[] } };
  const normalized = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-"); // PEP 503
  expect(project.dependencies.map(normalized)).not.toContain(normalized(project.name));
});

test("a .venv that takes longer than Bun's 10 s request timeout still gets its answer", async () => {
  fakeUv("/bin/sleep 15"); // Bun notices a timeout only every few seconds
  expect((await nb(["new", "iris"])).code).toBe(0);
}, 30_000);

test("without a name, the project is named for today, and the next one that day gets a number", async () => {
  fakeUv();
  const today = new Date().toISOString().slice(0, 10); // nb() runs nb in UTC
  expect((await nb(["new"])).out).toContain(`Created ${join(scratch, today, `${today}.nb.py`)}. `);
  expect((await nb(["new"])).out).toContain(`Created ${join(scratch, `${today}-2`, `${today}-2.nb.py`)}. `);
});

test("a name that is taken is refused, and its folder is left alone", async () => {
  fakeUv();
  const taken = join(scratch, "iris");
  mkdirSync(taken, { recursive: true });
  writeFileSync(join(taken, "mine.py"), "x = 1\n");
  expect(await nb(["new", "iris"])).toEqual({ code: 1, out: "", err: `nb: ${taken} already exists. Choose another name.\n` });
  expect(readdirSync(taken)).toEqual(["mine.py"]);
  expect(calls()).toEqual([]);
});

test.each(["../iris", "a/b", "-iris", "iris.", ".", "", "my iris"])("the name %p is refused, and nothing is made or started", async (name) => {
  const { code, out, err } = await nb(["new", "--", name]);
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toStartWith(`nb: "${name}" can't name a project. Use letters, digits, ".", "_" and "-"`);
  expect(existsSync(join(root, "home", "nb-scratch"))).toBe(false);
  expect(existsSync(join(root, "state"))).toBe(false);
});

test("a project whose notebook can't be written leaves no folder that takes the name", async () => {
  fakeUv();
  const name = "a".repeat(250); // short enough for the folder, but not for the notebook in it
  for (let i = 0; i < 2; i++) {
    const { code, out, err } = await nb(["new", name]);
    expect({ code, out }).toEqual({ code: 1, out: "" });
    expect(err).toMatch(/^nb: .*\.nb\.py could not be created \(ENAMETOOLONG.*\)\. Check that you can write there and that the path is not too long, then try again\.\n$/);
  }
  expect(readdirSync(scratch)).toEqual([]);
});

test("more than one name is refused", async () => {
  expect(await nb(["new", "a", "b"])).toEqual({ code: 1, out: "", err: 'nb: "nb new" takes one name. Run nb new [name].\n' });
});

test("a .venv that can't be created is reported, and the notebook stays for the next open to try again", async () => {
  fakeUv("echo 'no network' >&2; exit 1");
  const project = join(scratch, "iris");
  const { code, err } = await nb(["new", "iris"]);
  expect(code).toBe(1);
  const notebook = join(project, "iris.nb.py");
  expect(err).toStartWith(`nb: ${notebook} was created, but its .venv was not. Run "nb run ${notebook}" or open the notebook to try again.\n${join(project, ".venv")} could not be created.`);
  expect(err).toContain("no network");
  expect(readdirSync(project).sort()).toEqual(["iris.nb.py", "pyproject.toml"]);
});
