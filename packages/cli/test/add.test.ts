// Drives the real `nb add` command with a fake uv, which the server it starts finds on PATH.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROTOCOL_VERSION } from "@nb/protocol";
import { writeServerInfo } from "@nb/server/state";

const NB = [process.execPath, resolve(import.meta.dir, "../src/main.ts")];

let root: string;
let project: string;
let log: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-add-")));
  project = join(root, "project");
  log = join(root, "log");
  mkdirSync(join(root, "bin"));
  mkdirSync(join(project, "notes", "deep"), { recursive: true });
  writeFileSync(join(project, "pyproject.toml"), "");
});

afterEach(async () => {
  await nb(["server", "stop"]).result;
  rmSync(root, { recursive: true, force: true });
});

/** A uv that logs its process and arguments, makes the .venv if asked to, and else runs `install`. */
function fakeUv(install: string): void {
  const create = `/bin/mkdir -p "$2/bin"; echo > "$2/bin/python"; exit`;
  writeFileSync(join(root, "bin", "uv"), `#!/bin/sh\necho "$$ $*" >> '${log}'\n[ "$1" != venv ] || { ${create}; }\n${install}\n`, { mode: 0o755 });
}

const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

interface Result {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

function nb(args: string[], cwd = project): { child: Bun.Subprocess; result: Promise<Result> } {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  const env = { ...process.env, PATH: join(root, "bin"), XDG_STATE_HOME: join(root, "state"), NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" };
  const child = Bun.spawn([...NB, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { child, result: output.then(([out, err]) => ({ code: child.exitCode, out, err })) };
}

test("packages go into the .venv of the project that the current folder is in", async () => {
  fakeUv("");
  const venv = join(project, ".venv");
  const { code, out, err } = await nb(["add", "numpy", "polars[numpy]>=1"], join(project, "notes", "deep")).result;
  expect({ code, err }).toEqual({ code: 0, err: "" });
  expect(out).toStartWith(`Installing numpy, polars[numpy]>=1 in ${venv}.\nInstalled numpy, polars[numpy]>=1 in ${venv}. `);
  expect(calls().map((call) => call.replace(/^\d+ /, ""))).toEqual([
    `venv ${venv} --allow-existing`,
    `pip install --python ${join(venv, "bin", "python")} -- numpy polars[numpy]>=1`,
  ]);
});

test("relative paths start from the current folder, not the project's", async () => {
  const where = join(root, "where");
  fakeUv(`pwd > '${where}'`);
  const deep = join(project, "notes", "deep");
  expect((await nb(["add", "."], deep).result).code).toBe(0);
  expect(calls()[1]).toEndWith(" -- .");
  expect(readFileSync(where, "utf8")).toBe(`${deep}\n`);
});

test("outside a project, they go into the current folder's .venv", async () => {
  fakeUv("");
  const folder = join(root, "plain");
  mkdirSync(folder);
  expect((await nb(["add", "numpy"], folder).result).out).toContain(`Installed numpy in ${join(folder, ".venv")}.`);
});

test("a package that can't be installed is reported with the reason", async () => {
  fakeUv("echo 'no such package' >&2; exit 1");
  const { code, err } = await nb(["add", "pandsa"]).result;
  expect(code).toBe(1);
  expect(err).toStartWith("nb: pandsa could not be installed.");
  expect(err).toContain("no such package");
});

test("without a package, it says how to use it and starts nothing", async () => {
  expect(await nb(["add"]).result).toEqual({ code: 1, out: "", err: 'nb: "nb add" needs at least one package. Run nb add <pkg...>.\n' });
  expect(existsSync(join(root, "state"))).toBe(false);
});

/** Start an install that doesn't end, and wait until it runs. */
async function endless(): Promise<ReturnType<typeof nb> & { pid: number }> {
  fakeUv("while :; do /bin/sleep 0.05; done");
  const started = nb(["add", "numpy"]);
  while (calls().length < 2) await Bun.sleep(10);
  return { ...started, pid: parseInt(calls()[1] ?? "") };
}

async function gone(pid: number): Promise<void> {
  const isAlive = (): boolean => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  while (isAlive()) await Bun.sleep(10);
}

test("ctrl-c ends the install in the server too", async () => {
  const { child, result, pid } = await endless();
  child.kill("SIGINT");
  await result;
  expect(child.signalCode).toBe("SIGINT");
  await gone(pid);
});

test("a server that stops ends the install, and the command says what to do", async () => {
  const { result, pid } = await endless();
  expect((await nb(["server", "stop"]).result).code).toBe(0);
  expect(await result).toEqual({ code: 1, out: expect.any(String), err: "nb: The nb server stopped before the install ended. Run the command again.\n" });
  await gone(pid);
});

test("a server of an older nb, which can't install, is reported", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => (new URL(req.url).pathname === "/api/health" ? Response.json({ ok: true, pid: process.pid, version: PROTOCOL_VERSION }) : new Response("not found", { status: 404 })),
  });
  const state = join(root, "state", "nb");
  await writeServerInfo(state, { port: server.port ?? 0, token: "t", pid: process.pid });
  try {
    expect((await nb(["add", "numpy"]).result).err).toBe('nb: The server speaks another version of nb. Run "nb server stop", then try again.\n');
  } finally {
    await server.stop(true);
    rmSync(state, { recursive: true }); // it names this process, which "nb server stop" must not end
  }
});
