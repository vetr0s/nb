// `nb help agents`. The guide is checked against `nb --help`, and each of its example commands runs on a copy of
// iris, in a shell that finds this nb on its PATH. The tests share one server, which the first command starts.
// The agent audit's three tasks run here too, with the commands it used, so the guide keeps enough to do them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

interface Iris {
  readonly dir: string;
  readonly file: string;
  /** Run a shell command in the copy. */
  readonly sh: (command: string) => Promise<Result>;
}

/** A copy of examples/iris named `name`, whose .venv runs `python`. */
function copyIris(name: string): Iris {
  const dir = join(root, name);
  cpSync(join(REPO, "examples", "iris"), dir, { recursive: true, filter: (path) => !/\/\.(venv|nb)$/.test(path) });
  mkdirSync(join(dir, ".venv", "bin"), { recursive: true });
  writeFileSync(join(dir, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  return { dir, file: join(dir, "iris.nb.py"), sh: (command) => spawn(["/bin/sh", "-c", command], dir) };
}

test("nb help agents prints the guide, with an example of each step, and nb --help points to it", async () => {
  const guide = await nb("help", "agents");
  expect(guide).toMatchObject({ code: 0, err: "" });
  const commands = examples(guide.out);
  const used = new Set(commands.map((command) => /^nb (\w+)/.exec(command)?.[1]));
  for (const command of ["status", "run", "out", "vars", "restart"]) expect(used).toContain(command);
  expect(commands).toContainEqual(expect.stringMatching(/^nb run \S+ --cell [a-z]\w*$/)); // by name
  expect(commands).toContainEqual(expect.stringMatching(/^nb out \S+ \S+ --to \S+\.png$/));
  // The iris tests below check that these hold.
  const prose = guide.out.replace(/\s+/g, " ");
  expect(prose).toContain("A cell run alone uses the variables that earlier runs left in the kernel.");
  expect(prose).toContain("nb status doesn't say which. In iris, an edit to data/iris.csv makes every code cell stale");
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
  const { file, sh } = copyIris("iris");
  const guide = (await nb("help", "agents")).out;
  // The guide's edit step, as its examples reach the plot cell by name. Its line is iris's own with name=plot added.
  const edit = /^ *((# %% .+) name=plot)$/m.exec(guide);
  expect(edit).not.toBeNull();
  const [, named, marker] = edit!;
  expect(readFileSync(file, "utf8")).toContain(`${marker}\n`);
  writeFileSync(file, readFileSync(file, "utf8").replace(`${marker}\n`, `${named}\n`));

  const commands = examples(guide);
  expect(commands.length).toBeGreaterThan(4);
  for (const command of commands) expect({ command, ...(await sh(command)) }).toMatchObject({ command, code: 0 });

  // As the guide warns, on a new kernel nb vars lists nothing and a cell run alone lacks what the cells above it make.
  expect(await sh("nb restart iris.nb.py")).toMatchObject({ code: 0 });
  expect((await sh("nb vars iris.nb.py")).out).toContain("no globals");
  expect(await sh("nb run iris.nb.py --cell plot")).toMatchObject({ code: 1, err: expect.stringContaining("NameError: name 'df' is not defined") });
}, 180_000);

test.skipIf(!hasDeps)("audit: plot petal width by species, fix a cell broken on purpose, explain a stale cell", async () => {
  const { dir, file, sh } = copyIris("audit");
  const edit = (change: (text: string) => string): void => writeFileSync(file, change(readFileSync(file, "utf8")));

  // nb vars names the columns, so no frame is printed. The plot is looked at as a PNG.
  expect(await sh("nb run iris.nb.py")).toMatchObject({ code: 0 });
  expect((await sh("nb vars iris.nb.py")).out).toMatch(/^ +petal_width +float64\n +species +\w+$/m);
  edit((text) => `${text}\n# %% name=width\nax = df.boxplot(column="petal_width", by="species")\n`);
  expect(await sh("nb run iris.nb.py --cell width")).toMatchObject({ code: 0 });
  expect(await sh("nb out iris.nb.py width --to width.png")).toMatchObject({ code: 0 });
  expect(readFileSync(join(dir, "width.png")).subarray(1, 4).toString()).toBe("PNG");

  // The failed run names the error and the cell, and nb vars above has the column's right name.
  edit((text) => text.replace('groupby("species")', 'groupby("specie")'));
  expect(await sh("nb run iris.nb.py")).toMatchObject({ code: 1, err: expect.stringContaining("KeyError: 'specie'\nnb: Cell 2 failed.") });
  edit((text) => text.replace('groupby("specie")', 'groupby("species")'));
  expect(await sh("nb run iris.nb.py")).toMatchObject({ code: 0 });

  // As the guide says, a file that cell 1 reads makes every code cell stale, and nb status shows no more than that.
  appendFileSync(join(dir, "data", "iris.csv"), "5.0,3.0,1.5,0.2,setosa\n");
  const freshness = async (): Promise<string[]> =>
    (await sh("nb status iris.nb.py --json")).out.trimEnd().split("\n").map((line) => (JSON.parse(line) as { freshness: string }).freshness);
  let cells = await freshness();
  while (cells[0] !== "stale") cells = await freshness();
  expect(cells).toEqual(["stale", "stale", "stale", "stale"]);
}, 180_000);
