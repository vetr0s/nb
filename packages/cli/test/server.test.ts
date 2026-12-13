// Drives the real `nb server` command, each test with its own state folder and port.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROTOCOL_VERSION } from "@nb/protocol";
import { findServer, readServerInfo, writeServerInfo, type ServerInfo } from "@nb/server/state";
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

interface Options {
  readonly port?: number | string;
  readonly command?: string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
}

function nbServer(action: string, { command = SOURCE, ...options }: Options = {}): Promise<Result> {
  return run([...command, "server", action], options);
}

async function run(command: string[], { port = 0, cwd = root, env = {} }: Omit<Options, "command"> = {}): Promise<Result> {
  const child = Bun.spawn(command, {
    cwd,
    env: { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: String(port), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  pids.add(child.pid);
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  pids.delete(child.pid);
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

/** Free now, and below the ports that Linux and macOS hand out for port 0, so nothing takes it while a start waits. */
function unusedPort(): number {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    try {
      void Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
      return port;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    }
  }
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

test("start, status and stop never go through a proxy", async () => {
  const proxy = `http://127.0.0.1:${unusedPort()}`;
  const env = { HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" };
  expect(await nbServer("start", { env })).toMatchObject({ code: 0, err: "" });
  const { pid } = await recorded();
  expect(await nbServer("status", { env })).toMatchObject({ code: 0, err: "" });
  expect(await nbServer("stop", { env })).toEqual({ code: 0, out: `nb server stopped (pid ${pid}).\n`, err: "" });
}, 30_000);

test("a second server on another port refuses to run, and the first can still be stopped", async () => {
  await nbServer("start", { port: unusedPort() });
  const first = await recorded();
  const dev = await run([process.execPath, join(REPO, "packages/server/src/main.ts")], { port: unusedPort() });
  expect(dev.code).toBe(1);
  expect(dev.err).toContain(`already running on port ${first.port} (pid ${first.pid})`);
  expect(dev.err).toContain("nb server stop");
  expect(await recorded()).toEqual(first);
  expect((await nbServer("stop")).out).toBe(`nb server stopped (pid ${first.pid}).\n`);
});

test("a reload by bun --watch, as in bun run dev, doesn't count as a second server", async () => {
  const entry = join(root, "dev.ts");
  const source = `import { serve } from ${JSON.stringify(join(REPO, "packages/server/src/serve.ts"))};\nawait serve();\n`;
  writeFileSync(entry, source);
  const dev = run([process.execPath, "--watch", entry], { port: unusedPort() });
  const running = async (oldToken?: string): Promise<ServerInfo> => {
    for (;;) {
      const found = await findServer(state);
      if (found.state === "running" && found.info.token !== oldToken) return found.info;
      await Bun.sleep(20);
    }
  };
  const before = await running();
  writeFileSync(entry, `${source}// changed\n`);
  const after = await running(before.token);
  expect(after.port).toBe(before.port);
  process.kill(after.pid, "SIGTERM");
  expect((await dev).err).not.toContain("already running");
}, 15_000);

test("the dev server prints a link to the web app with its token and the iris example, and records where nb opens it", async () => {
  const dev = run([process.execPath, join(REPO, "packages/server/src/main.ts")], { port: unusedPort() });
  let found = await findServer(state);
  while (found.state !== "running") {
    await Bun.sleep(20);
    found = await findServer(state);
  }
  process.kill(found.info.pid, "SIGTERM");
  expect(found.info.page).toBe("http://127.0.0.1:5173");
  const query = new URLSearchParams({ token: found.info.token, project: join(REPO, "examples/iris"), path: "iris.nb.py" });
  expect((await dev).out).toContain(`Open http://127.0.0.1:5173/?${query}\n`);
}, 15_000);

test.each([
  ["refuses", () => new Response("hello", { status: 401 })],
  ["answers with a page", () => new Response("<!doctype html>")],
  ["answers with JSON", () => Response.json({ ok: true })],
])("a recorded pid whose port %s is reported, never killed, and start replaces it (#109)", async (_, answer) => {
  // Another program took the port, and answers every request.
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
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

test("two starts at once beside a recorded server that never answers end with one new server", async () => {
  const hung = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
  await writeServerInfo(state, { port: hung.port ?? 0, token: "old", pid: bystander() });
  const port = unusedPort();
  const results = await Promise.all([nbServer("start", { port }), nbServer("start", { port })]);
  const { pid } = await recorded();
  for (const { code, out, err } of results) {
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out).toContain(`http://127.0.0.1:${port} (pid ${pid})`);
  }
  await hung.stop(true);
}, 60_000);

test("a start beside a recorded server that never answers waits for it once, not twice", async () => {
  const hung = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
  await writeServerInfo(state, { port: hung.port ?? 0, token: "old", pid: bystander() });
  try {
    const begun = performance.now();
    expect(await nbServer("start")).toMatchObject({ code: 0, err: "" });
    expect(performance.now() - begun).toBeLessThan(9000); // one 6 s look, then the new server's start
  } finally {
    await hung.stop(true);
  }
}, 30_000);

test("a start ends at its deadline while it asks a server that wrote server.json late", async () => {
  const hung = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
  const port = hung.port ?? 0;
  const start = nbServer("start", { port });
  const log = join(state, "server.log");
  while (!existsSync(log) || !readFileSync(log, "utf8").includes("is in use")) await Bun.sleep(10);
  await writeServerInfo(state, { port, token: "new", pid: bystander() });
  const lost = performance.now();
  try {
    const { code, err } = await start;
    expect({ code, lost: err.includes(`Port ${port} is in use`) }).toEqual({ code: 1, lost: true });
    // Losing the port leaves 3 s for the winner to answer, and a 6 s look must not outlast them.
    expect(performance.now() - lost).toBeLessThan(4000);
  } finally {
    await hung.stop(true);
  }
}, 15_000);

test("a start that finds a server of another version ends the server it started", async () => {
  let answering = false;
  const pid = bystander();
  const health = Response.json({ ok: true, pid, version: PROTOCOL_VERSION + 1 });
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (answering ? health.clone() : new Promise<Response>(() => {})) });
  await writeServerInfo(state, { port: other.port ?? 0, token: "old", pid });
  // Ours waits for the locked index.db while the other server begins to answer.
  const index = new Database(join(state, "index.db"));
  index.exec("BEGIN EXCLUSIVE");
  const start = nbServer("start");
  const log = join(state, "server.log");
  try {
    while (!existsSync(log)) await Bun.sleep(10);
    answering = true;
    const { code, err } = await start;
    expect({ code, other: err.includes(`nb version ${PROTOCOL_VERSION + 1}`) }).toEqual({ code: 1, other: true });
    index.exec("ROLLBACK");
    await Bun.sleep(1000); // long enough for a server left running to record itself
    expect((await readServerInfo(state))?.pid).toBe(pid);
    expect(readFileSync(log, "utf8")).not.toContain("nb server on");
  } finally {
    index.close();
    await other.stop(true);
  }
}, 20_000);

test.each([
  ["write server.json", 1500, 0],
  ["answer, as a busy one can be", 0, 1000],
])("a start that loses the port waits for a winner that is slow to %s", async (_, writeAfter, answerAfter) => {
  const pid = bystander();
  const answer = async (): Promise<Response> => {
    await Bun.sleep(answerAfter);
    return Response.json({ ok: true, pid, version: PROTOCOL_VERSION });
  };
  const winner = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
  const port = winner.port ?? 0;
  const start = nbServer("start", { port });
  const log = join(state, "server.log");
  while (!existsSync(log) || !readFileSync(log, "utf8").includes("is in use")) await Bun.sleep(10);
  await Bun.sleep(writeAfter);
  await writeServerInfo(state, { port, token: "new", pid });
  expect(await start).toEqual({ code: 0, out: `nb server is already running on http://127.0.0.1:${port} (pid ${pid}).\n`, err: "" });
  await winner.stop(true);
}, 15_000);

test.each<[what: string, health: { version?: number }, said: string]>([
  ["another version", { version: PROTOCOL_VERSION + 1 }, `The running server is nb version ${PROTOCOL_VERSION + 1}, and this nb is version ${PROTOCOL_VERSION}.`],
  ["no version", {}, `The running server is an older nb that reports no version, and this nb is version ${PROTOCOL_VERSION}.`],
])("a server that reports %s is refused at once by every command but stop, which stops it", async (_, health, said) => {
  const pid = bystander();
  const old = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : Response.json({ ok: true, pid, ...health })),
    websocket: { message() {} }, // it never sends the snapshot that nb run waits for
  });
  await writeServerInfo(state, { port: old.port ?? 0, token: "old", pid });
  const notebook = join(root, "demo.nb.py");
  writeFileSync(notebook, "# %%\nx = 1\n");
  const refused = { code: 1, out: "", err: `nb: ${said} Run "nb server stop", then try again.\n` };
  try {
    const begun = performance.now();
    expect(await run([...SOURCE, "run", notebook])).toEqual(refused);
    expect(performance.now() - begun).toBeLessThan(2000);
    expect(await nbServer("status")).toEqual(refused);
    expect(await nbServer("start")).toEqual(refused);
    expect(await nbServer("stop")).toEqual({ code: 0, out: `nb server stopped (pid ${pid}).\n`, err: "" });
  } finally {
    await old.stop(true);
  }
}, 10_000);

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
}, 15_000);

test("the started server refuses the Vite dev server's origin, and its log is private", async () => {
  await nbServer("start");
  const { port, token } = await recorded();
  const headers = { authorization: `Bearer ${token}`, origin: "http://127.0.0.1:5173" };
  expect((await fetch(`http://127.0.0.1:${port}/ws`, { headers })).status).toBe(403);
  expect(statSync(join(state, "server.log")).mode & 0o777).toBe(0o600);
});

test("a first run says that it installs packages, stop ends the install, and the next run starts it over", async () => {
  const project = join(root, "project");
  const bin = join(root, "bin");
  const [installs, hold] = [join(root, "installs"), join(root, "hold")];
  mkdirSync(project);
  mkdirSync(bin);
  writeFileSync(hold, "");
  writeFileSync(join(project, "pyproject.toml"), '[project]\nname = "demo"\nversion = "1"\ndependencies = ["pandas"]\n');
  writeFileSync(join(project, "demo.nb.py"), "# %%\nprint('ran')\n");
  const uv = `[ "$1" = pip ] || exec '${python}' -m venv --without-pip "$2"\necho >> '${installs}'\nwhile [ -e '${hold}' ]; do sleep 0.05; done`;
  writeFileSync(join(bin, "uv"), `#!/bin/sh\n${uv}\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const nbRun = (): Promise<Result> => run([...SOURCE, "run", join(project, "demo.nb.py")], { env });

  const first = nbRun();
  while (!existsSync(installs)) await Bun.sleep(10);
  const { pid } = await recorded();
  await Bun.sleep(1500); // long enough for the notice
  expect(await nbServer("stop")).toEqual({ code: 0, out: `nb server stopped (pid ${pid}).\n`, err: "" });
  const { code, out, err } = await first;
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toStartWith("nb: Opening the notebook. The first time, this installs the project's packages.\n");
  expect(existsSync(join(project, ".venv"))).toBe(false);

  rmSync(hold);
  expect(await nbRun()).toMatchObject({ code: 0, out: "ran\n" });
  expect(readFileSync(installs, "utf8")).toBe("\n\n");
}, 30_000);

test("the help lists only commands that nb has", async () => {
  const { out } = await run([...SOURCE, "--help"]);
  const listed = new Set([...out.matchAll(/^  nb (\w+)/gm)].map(([, name]) => name));
  expect([...listed]).toEqual(["new", "run", "status", "out", "attach", "vars", "restart", "interrupt", "add","export", "check", "history", "ls", "gc", "server", "help"]);
  expect(out).toStartWith("usage:\n  nb                         open the web UI for the current folder's notebook\n");
  expect((await run([...SOURCE, "cp"])).err).toStartWith('nb: unknown command "cp".');
});

test("an unknown or missing action is an error that lists the actions", async () => {
  for (const action of ["bogus", ""]) {
    const { code, err } = await nbServer(action);
    expect(code).toBe(1);
    expect(err).toContain("nb server start|stop|status");
  }
});

test("the compiled CLI starts a server that serves the web app and runs cells, whatever .env the folder has (#67)", async () => {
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
  const asked = (path: string): Promise<Response> => fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const page = await (await asked("/")).text();
  const script = /<script type="module" crossorigin src="(\/assets\/index-[\w-]+\.js)">/.exec(page)?.[1] ?? "no script in the page";
  const loaded = await asked(script);
  expect({ status: loaded.status, type: loaded.headers.get("content-type") }).toEqual({ status: 200, type: "text/javascript;charset=utf-8" });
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
