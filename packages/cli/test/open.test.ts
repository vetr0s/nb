// Drives the real `nb` command without arguments, with its own state folder and a fake browser opener on PATH.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readServerInfo, type ServerInfo } from "@nb/server/state";

const NB = [process.execPath, resolve(import.meta.dir, "../src/main.ts")];

let root: string;
let project: string;
let opened: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-open-")));
  project = join(root, "project");
  opened = join(root, "opened");
  mkdirSync(join(root, "bin"));
  mkdirSync(join(project, "sub"), { recursive: true });
  writeFileSync(join(project, "pyproject.toml"), '[project]\nname = "demo"\nversion = "1"\n');
  opener(`printf '%s\\n' "$@" >> '${opened}'`);
});

afterEach(async () => {
  await nb(["server", "stop"]);
  rmSync(root, { recursive: true, force: true });
});

/** Make macOS's and Linux's openers both run `script`. */
function opener(script: string): void {
  for (const name of ["open", "xdg-open"]) writeFileSync(join(root, "bin", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

interface Result {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

async function nb(args: string[], cwd = project): Promise<Result> {
  const env = { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0" };
  const child = Bun.spawn([...NB, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: child.exitCode, out, err };
}

async function server(): Promise<ServerInfo> {
  const info = await readServerInfo(join(root, "state", "nb"));
  if (info === null) throw new Error("no server.json");
  return info;
}

const urls = (): string[] => (existsSync(opened) ? readFileSync(opened, "utf8").trim().split("\n") : []);

function notebook(path: string, minutesAgo = 0): void {
  writeFileSync(path, "# %%\nprint(1)\n");
  const time = Date.now() / 1000 - minutesAgo * 60;
  utimesSync(path, time, time);
}

test("nb starts the server and opens its page for the folder's notebook, with the token for the first load", async () => {
  notebook(join(project, "a.nb.py"));
  expect(await nb([])).toEqual({ code: 0, out: "Opened a.nb.py in the browser.\n", err: "" });
  const { port, token } = await server();
  expect(urls()).toEqual([`http://127.0.0.1:${port}/?${new URLSearchParams({ token, project, path: "a.nb.py" })}`]);
});

test("in a project's subfolder, nb opens the notebook there that changed last, by its path in the project", async () => {
  const sub = join(project, "sub");
  notebook(join(sub, "b.nb.py"), 2);
  notebook(join(sub, "c.nb.py"), 1);
  notebook(join(sub, "d.nb.py"), 3);
  notebook(join(project, "e.nb.py")); // not in the current folder
  notebook(join(sub, "f.py"));
  mkdirSync(join(sub, "g.nb.py"));
  expect(await nb([], sub)).toEqual({ code: 0, out: "Opened c.nb.py in the browser.\n", err: "" });
  const [url = ""] = urls();
  expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({ project, path: "sub/c.nb.py" });
});

test("in a folder without a notebook, nb says how to get one and starts nothing", async () => {
  notebook(join(project, "sub", "a.py"));
  expect(await nb([])).toEqual({
    code: 1,
    out: "",
    err: `nb: There is no notebook (.nb.py) in ${project}. Run nb in a folder that has one, or make one with "nb new".\n`,
  });
  expect(urls()).toEqual([]);
  expect(existsSync(join(root, "state", "nb", "server.json"))).toBe(false);
});

test("when the browser can't be opened, nb gives the link to open by hand", async () => {
  opener("exit 3");
  notebook(join(project, "a.nb.py"));
  const { code, out, err } = await nb([]);
  const { port, token } = await server();
  const url = `http://127.0.0.1:${port}/?${new URLSearchParams({ token, project, path: "a.nb.py" })}`;
  const name = process.platform === "darwin" ? "open" : "xdg-open";
  expect({ code, out, err }).toEqual({ code: 1, out: "", err: `nb: The browser could not be opened (${name} exited with code 3). Open this link in it: ${url}\n` });
});
