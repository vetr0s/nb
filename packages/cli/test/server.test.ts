// Drives the real `nb server` command, each test with its own state folder and port.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readServerInfo, writeServerInfo, type ServerInfo } from "@nb/server/state";
import { FakeClient } from "../../server/test/fixtures/fake-client.ts";

const REPO = resolve(import.meta.dir, "../../..");
const SOURCE = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");

let root: string;
let state: string;
const pids = new Set<number>();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-cli-")));
  state = join(root, "state", "nb");
});

afterEach(async () => {
  const left = await readServerInfo(state);
  if (left !== null) pids.add(left.pid);
  for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  pids.clear();
  rmSync(root, { recursive: true, force: true });
});

interface Result {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function nbServer(action: string, { port = 0, command = SOURCE, cwd = root }: { port?: number | string; command?: string[]; cwd?: string } = {}): Promise<Result> {
  const env = { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: String(port) };
  const child = Bun.spawn([...command, "server", action], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

async function recorded(): Promise<ServerInfo> {
  const info = await readServerInfo(state);
  if (info === null) throw new Error("no server.json");
  pids.add(info.pid);
  return info;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A process that is not an nb server, for a pid the system gave to something else. */
function bystander(): number {
  const { pid } = Bun.spawn(["sleep", "60"]);
  pids.add(pid);
  return pid;
}

async function deadPid(): Promise<number> {
  const child = Bun.spawn(["true"]);
  await child.exited;
  return child.pid;
}

function unusedPort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port ?? 0; // gone once it stops
  void probe.stop(true);
  return port;
}

const NOT_RUNNING = 'nb server is not running. Start it with "nb server start".\n';

test("start, status and stop follow one server, and repeating start or stop changes nothing", async () => {
  expect(await nbServer("status")).toEqual({ code: 1, out: NOT_RUNNING, err: "" });

  const started = await nbServer("start");
  const info = await recorded();
  const where = `http://127.0.0.1:${info.port} (pid ${info.pid})`;
  expect(started).toEqual({ code: 0, out: `nb server started on ${where}.\n`, err: "" });
  expect(await nbServer("status")).toEqual({ code: 0, out: `nb server is running on ${where}.\n`, err: "" });

  expect(await nbServer("start")).toEqual({ code: 0, out: `nb server is already running on ${where}.\n`, err: "" });
  expect(await recorded()).toEqual(info);

  expect(await nbServer("stop")).toEqual({ code: 0, out: `nb server stopped (pid ${info.pid}).\n`, err: "" });
  expect(isAlive(info.pid)).toBe(false);
  expect(existsSync(join(state, "server.json"))).toBe(false);
  expect(await nbServer("stop")).toEqual({ code: 0, out: "nb server is not running.\n", err: "" });
});

test("two starts at once end with one server", async () => {
  const port = unusedPort();
  const results = await Promise.all([nbServer("start", { port }), nbServer("start", { port })]);
  const { pid } = await recorded();
  for (const { code, out, err } of results) {
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toContain(`http://127.0.0.1:${port} (pid ${pid})`);
  }
});

test("a server.json left by a crash counts as not running, and start replaces it (#109)", async () => {
  const stale = { port: unusedPort(), token: "old", pid: await deadPid() };
  await writeServerInfo(state, stale);
  expect(await nbServer("status")).toEqual({ code: 1, out: NOT_RUNNING, err: "" });
  expect((await nbServer("stop")).out).toBe("nb server is not running.\n");
  expect((await nbServer("start")).code).toBe(0);
  expect((await recorded()).pid).not.toBe(stale.pid);
  expect((await nbServer("status")).code).toBe(0);
});

test("a recorded pid that doesn't answer as nb is reported, never killed, and start replaces it (#109)", async () => {
  // Another program took the port, and answers every request.
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("hello", { status: 401 }) });
  const pid = bystander();
  await writeServerInfo(state, { port: other.port ?? 0, token: "old", pid });
  for (const action of ["status", "stop"]) {
    const { code, err } = await nbServer(action);
    expect(code).toBe(1);
    expect(err).toContain(`pid ${pid}`);
    expect(err).toContain(`port ${other.port}`);
  }
  expect((await nbServer("start")).code).toBe(0);
  expect((await recorded()).pid).not.toBe(pid);
  expect(isAlive(pid)).toBe(true);
  await other.stop(true);
});

test("start says why the server could not start", async () => {
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const taken = await nbServer("start", { port: other.port });
  expect(taken.code).toBe(1);
  expect(taken.err).toContain(`Port ${other.port} is in use`);
  expect(taken.err).toContain("NB_PORT");
  expect(existsSync(join(state, "server.json"))).toBe(false);
  await other.stop(true);

  const invalid = await nbServer("start", { port: "http" });
  expect(invalid.code).toBe(1);
  expect(invalid.err).toContain('NB_PORT is "http"');
  expect(invalid.err).not.toContain("is in use"); // the log of the first failure
});

test("the started server refuses the Vite dev server's origin, and its log is private", async () => {
  await nbServer("start");
  const { port, token } = await recorded();
  const headers = { authorization: `Bearer ${token}`, origin: "http://127.0.0.1:5173" };
  expect((await fetch(`http://127.0.0.1:${port}/ws`, { headers })).status).toBe(403);
  expect(statSync(join(state, "server.log")).mode & 0o777).toBe(0o600);
});

test("an unknown or missing action is an error that lists the actions", async () => {
  for (const action of ["bogus", ""]) {
    const { code, err } = await nbServer(action);
    expect(code).toBe(1);
    expect(err).toContain("nb server start|stop|status");
  }
});

test("the compiled CLI starts a server that runs cells, whatever .env the folder has (#67)", async () => {
  const nb = join(root, "nb");
  const build = Bun.spawnSync([process.execPath, "run", "build:cli", "--outfile", nb], { cwd: REPO });
  expect(build.stderr.toString()).not.toContain("error");
  const project = join(root, "project");
  mkdirSync(join(project, ".venv", "bin"), { recursive: true });
  writeFileSync(join(project, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(project, "demo.nb.py"), "# %%\nimport os\nprint(6 * 7, os.environ.get('NB_TEST_LEAK'))\n");
  writeFileSync(join(project, ".env"), "NB_TEST_LEAK=leaked\n");

  expect(await nbServer("start", { command: [nb], cwd: project })).toMatchObject({ code: 0, err: "" });
  const { port, token } = await recorded();
  const client = new FakeClient();
  const url = `ws://127.0.0.1:${port}/ws?${new URLSearchParams({ project, path: "demo.nb.py" })}`;
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
  const finished = client.next((m) => m.type === "runFinished" || m.type === "openFailed");
  ws.onmessage = (event) => client.send(JSON.parse(String(event.data)));
  ws.onopen = () => ws.send(JSON.stringify({ type: "run", cellIds: ["c1"] }));
  expect(await finished).toMatchObject({ type: "runFinished", status: "ok" });
  expect(JSON.stringify(client.got)).toContain("42 None");
  ws.close();
  expect((await nbServer("stop", { command: [nb], cwd: project })).code).toBe(0);
}, 30_000);
