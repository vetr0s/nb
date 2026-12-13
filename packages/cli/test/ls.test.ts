// Drives the real `nb ls` command, with a state folder of its own.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROTOCOL_VERSION } from "@nb/protocol";
import { writeServerInfo } from "@nb/server/state";

const NB = [process.execPath, resolve(import.meta.dir, "../src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-ls-")));
});

afterEach(async () => {
  await nb(["server", "stop"]);
  rmSync(root, { recursive: true, force: true });
});

interface Result {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

async function nb(args: string[]): Promise<Result> {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  const env = { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" };
  const child = Bun.spawn([...NB, ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: child.exitCode, out, err };
}

/** A project with the notebook a.nb.py, whose .venv is the test Python. */
function makeProject(name: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, ".venv", "bin"), { recursive: true });
  writeFileSync(join(dir, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(dir, "pyproject.toml"), "");
  writeFileSync(join(dir, "a.nb.py"), "# %%\nx = 1\n");
  return dir;
}

test("it lists the projects whose notebooks were opened, the one opened last first, after a restart too", async () => {
  const [a, b] = [makeProject("a"), makeProject("b")];
  expect((await nb(["run", join(a, "a.nb.py")])).code).toBe(0);
  expect((await nb(["run", join(b, "a.nb.py")])).code).toBe(0);
  expect(await nb(["ls"])).toEqual({ code: 0, out: `${b}\n${a}\n`, err: "" });
  expect((await nb(["server", "stop"])).code).toBe(0);
  expect(await nb(["ls"])).toEqual({ code: 0, out: `${b}\n${a}\n`, err: "" });
}, 20_000);

test("a damaged index.db, or one from a newer nb, leaves the list in memory, and the server log says why", async () => {
  const a = makeProject("a");
  const state = join(root, "state", "nb");
  const index = join(state, "index.db");
  mkdirSync(state, { recursive: true });
  const damaged = () => writeFileSync(index, "not a database, not a database, not a database, not a database, not a database");
  const newer = () => {
    const db = new Database(index);
    db.run("PRAGMA journal_mode = WAL"); // as every nb writes it
    db.run("PRAGMA user_version = 9");
    db.close();
  };
  for (const make of [damaged, newer]) {
    rmSync(index, { force: true });
    make();
    const before = readFileSync(index);
    expect((await nb(["run", join(a, "a.nb.py")])).code).toBe(0);
    expect(await nb(["ls"])).toEqual({ code: 0, out: `${a}\n`, err: "" });
    expect(readFileSync(join(state, "server.log"), "utf8")).toContain(`${index} could not be opened (`);
    expect((await nb(["server", "stop"])).code).toBe(0);
    expect(readFileSync(index)).toEqual(before);
  }
}, 30_000);

test("with no projects yet, it prints no folder and says why on stderr", async () => {
  expect(await nb(["ls"])).toEqual({ code: 0, out: "", err: "No projects yet. A project is listed once a notebook in it has been opened.\n" });
});

test("with an argument, it says how to use it and starts nothing", async () => {
  expect(await nb(["ls", "x"])).toEqual({ code: 1, out: "", err: 'nb: "nb ls" takes no arguments. Run nb ls.\n' });
  expect(existsSync(join(root, "state"))).toBe(false);
});

test("a server of an older nb, which can't list projects, is reported", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => (new URL(req.url).pathname === "/api/health" ? Response.json({ ok: true, pid: process.pid, version: PROTOCOL_VERSION }) : new Response("not found", { status: 404 })),
  });
  const state = join(root, "state", "nb");
  await writeServerInfo(state, { port: server.port ?? 0, token: "t", pid: process.pid });
  try {
    expect(await nb(["ls"])).toEqual({ code: 1, out: "", err: 'nb: The server speaks another version of nb. Run "nb server stop", then try again.\n' });
  } finally {
    await server.stop(true);
    rmSync(state, { recursive: true }); // it names this process, which "nb server stop" must not end
  }
});
