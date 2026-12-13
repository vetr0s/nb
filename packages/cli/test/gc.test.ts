// Drives the real `nb gc` command, with a state folder of its own.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROTOCOL_VERSION } from "@nb/protocol";
import { writeServerInfo } from "@nb/server/state";

const NB = [process.execPath, resolve(import.meta.dir, "../src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-gc-")));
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

async function nb(args: string[], cwd = root): Promise<Result> {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  const env = { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" };
  const child = Bun.spawn([...NB, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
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

test("it cleans up the project that the current folder is in, and the list of projects", async () => {
  const [kept, gone] = [makeProject("kept"), makeProject("gone")];
  for (const dir of [gone, kept]) expect((await nb(["run", join(dir, "a.nb.py")])).code).toBe(0);
  const db = new Database(join(kept, ".nb", "nb.db"));
  for (let i = 0; i < 25; i++) db.run("INSERT INTO runs (notebook, cell_hash, started_at, status) VALUES ('a.nb.py', 'h', 0, 'ok')");
  db.close();
  const blobs = join(kept, ".nb", "blobs");
  mkdirSync(blobs, { recursive: true });
  for (const name of [".tmp-abc", "a".repeat(64)]) {
    writeFileSync(join(blobs, name), "");
    utimesSync(join(blobs, name), new Date(0), new Date(0));
  }
  rmSync(gone, { recursive: true });
  mkdirSync(join(kept, "notes"));
  expect(await nb(["gc"], join(kept, "notes"))).toEqual({
    code: 0,
    out: `Removed 5 old runs and 2 unused files from ${join(kept, ".nb")}.\n${gone} is gone, so "nb ls" no longer lists it.\n`,
    err: "",
  });
  expect(readdirSync(blobs)).toEqual([]);
  expect((await nb(["ls"])).out).toBe(`${kept}\n`);
}, 20_000);

test("what the server can't do is an error", async () => {
  const dir = makeProject("a");
  writeFileSync(join(dir, "pyproject.toml"), "[tool.nb]\nkeep-versions = 0\n");
  expect(await nb(["gc"], dir)).toEqual({ code: 1, out: "", err: expect.stringMatching(/^nb: keep-versions in /) });
});

test("with an argument, it says how to use it and starts nothing", async () => {
  expect(await nb(["gc", "x"])).toEqual({ code: 1, out: "", err: 'nb: "nb gc" takes no arguments. Run nb gc in the project\'s folder.\n' });
  expect(existsSync(join(root, "state"))).toBe(false);
});

test("a server of an older nb, which can't do it, is reported", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => (new URL(req.url).pathname === "/api/health" ? Response.json({ ok: true, pid: process.pid, version: PROTOCOL_VERSION }) : new Response("not found", { status: 404 })),
  });
  const state = join(root, "state", "nb");
  await writeServerInfo(state, { port: server.port ?? 0, token: "t", pid: process.pid });
  try {
    expect(await nb(["gc"])).toEqual({ code: 1, out: "", err: 'nb: The server speaks another version of nb. Run "nb server stop", then try again.\n' });
  } finally {
    await server.stop(true);
    rmSync(state, { recursive: true }); // it names this process, which "nb server stop" must not end
  }
});
