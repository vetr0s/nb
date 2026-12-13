// `nb help agents`. The guide is checked against `nb --help`, and each of its example commands runs on a copy of
// iris, in a shell that finds this nb on its PATH. The tests share one server, which the first command starts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../..");
const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
const hasDeps = python !== null && Bun.spawnSync([python, "-c", "import pandas, matplotlib"]).exitCode === 0;

let root: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-help-")));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "nb"), `#!/bin/sh\nexec ${NB.map((part) => `'${part}'`).join(" ")} "$@"\n`, { mode: 0o755 });
});

afterAll(async () => {
  await nb("server", "stop");
  rmSync(root, { recursive: true, force: true });
});

interface Result {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

function spawn(command: string[], cwd = root): Promise<Result> {
  const env = { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0", PATH: `${join(root, "bin")}:${process.env.PATH}` };
  const child = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return output.then(([out, err]) => ({ code: child.exitCode, out, err }));
}

const nb = (...args: string[]): Promise<Result> => spawn([...NB, ...args]);

/** The guide's example commands: its lines that start with `$ `, without it. */
function examples(guide: string): string[] {
  return [...guide.matchAll(/^ *\$ (.+)$/gm)].map(([, command]) => command!);
}

test("nb help agents prints the guide, with an example of each step, and nb --help points to it", async () => {
  const guide = await nb("help", "agents");
  expect(guide).toMatchObject({ code: 0, err: "" });
  const commands = examples(guide.out);
  const used = new Set(commands.map((command) => /^nb (\w+)/.exec(command)?.[1]));
  for (const command of ["status", "run", "out", "vars", "restart"]) expect(used).toContain(command);
  expect(commands).toContainEqual(expect.stringMatching(/^nb run \S+ --cell [a-z]\w*$/)); // by name
  expect(commands).toContainEqual(expect.stringMatching(/^nb out \S+ \S+ --to \S+\.png$/));
  expect((await nb("--help")).out).toMatch(/^  nb help agents +\S/m);
});

test("every command the guide names is in nb --help", async () => {
  const listed = new Set([...(await nb("--help")).out.matchAll(/^  nb (\w+)/gm)].map(([, name]) => name));
  const named = new Set([...(await nb("help", "agents")).out.matchAll(/\bnb (\w+)/g)].map(([, name]) => name));
  expect(named.size).toBeGreaterThan(4);
  expect([...named].filter((name) => !listed.has(name))).toEqual([]);
});

test("nb help without its one topic says what to run", async () => {
  const usage = { code: 1, out: "", err: 'nb: "nb help" has one topic. Run nb help agents, or nb --help for the commands.\n' };
  expect(await nb("help")).toEqual(usage);
  expect(await nb("help", "cats")).toEqual(usage);
  expect(await nb("help", "agents", "more")).toEqual(usage);
});

// It runs where pandas and matplotlib are installed (set NB_TEST_PYTHON to such a python).
test.skipIf(!hasDeps)("iris: each example command in the guide exits 0, in the guide's order", async () => {
  const iris = join(root, "iris");
  cpSync(join(REPO, "examples", "iris"), iris, { recursive: true, filter: (path) => !/\/\.(venv|nb)$/.test(path) });
  mkdirSync(join(iris, ".venv", "bin"), { recursive: true });
  writeFileSync(join(iris, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  const file = join(iris, "iris.nb.py");
  const guide = (await nb("help", "agents")).out;
  // The guide's edit step, as its examples reach the plot cell by name. Its line is iris's own with name=plot added.
  const edit = /^ *((# %% .+) name=plot)$/m.exec(guide);
  expect(edit).not.toBeNull();
  const [, named, marker] = edit!;
  expect(readFileSync(file, "utf8")).toContain(`${marker}\n`);
  writeFileSync(file, readFileSync(file, "utf8").replace(`${marker}\n`, `${named}\n`));

  const commands = examples(guide);
  expect(commands.length).toBeGreaterThan(4);
  for (const command of commands) expect({ command, ...(await spawn(["/bin/sh", "-c", command], iris)) }).toMatchObject({ command, code: 0 });
}, 180_000);
