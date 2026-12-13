// Installing through the server: the `install` operation of a notebook, and POST /api/packages for `nb add`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InstallBroadcast, ServerBroadcast } from "@nb/protocol";
import { createServer } from "../src/server.ts";
import { SessionRegistry } from "../src/session/registry.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const realPath = process.env.PATH;
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");

let root: string;
let project: string;
let log: string;
let go: string;
let sessions: SessionRegistry;
let server: ReturnType<typeof createServer>;

// uv is a script that logs its arguments and waits for the file `go`. It fails for the package `pandsa`.
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-install-")));
  project = join(root, "project");
  log = join(root, "log");
  go = join(root, "go");
  mkdirSync(join(root, "bin"));
  mkdirSync(join(project, ".venv", "bin"), { recursive: true });
  writeFileSync(join(project, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(project, "demo.nb.py"), "# %%\nx = 1\n");
  const uv = `echo "$$ $*" >> '${log}'\nwhile [ ! -e '${go}' ]; do /bin/sleep 0.02; done\n[ "$6" != pandsa ] || { echo "no such package" >&2; exit 1; }`;
  writeFileSync(join(root, "bin", "uv"), `#!/bin/sh\n${uv}\n`, { mode: 0o755 });
  process.env.PATH = join(root, "bin");
  sessions = new SessionRegistry();
  server = createServer({ port: 0, token: "secret", sessions });
});

afterEach(async () => {
  process.env.PATH = realPath;
  await server.stop(true);
  await sessions.close();
  rmSync(root, { recursive: true, force: true });
});

const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const installed = (name: string): string => `pip install --python ${join(project, ".venv", "bin", "python")} -- ${name}`;

async function installing(): Promise<number> {
  while (calls().length === 0) await Bun.sleep(10);
  return parseInt(calls()[0] ?? "");
}

const ended = (m: ServerBroadcast): boolean => m.type === "install" && m.state !== "installing";
const installs = ({ got }: FakeClient): ServerBroadcast[] => got.filter((m) => m.type === "install");

test("every client hears how an install goes, one that joins meanwhile too, and it runs once", async () => {
  const session = await sessions.open(project, "demo.nb.py");
  const [a, b, late] = [new FakeClient(), new FakeClient(), new FakeClient()];
  session.join(a);
  session.join(b);
  session.apply(a, { type: "install", package: "scikit-learn" });
  session.apply(b, { type: "install", package: "scikit-learn" });
  await installing();
  session.join(late);
  expect(late.types().slice(-2)).toEqual(["install", "joined"]);
  const done = late.next(ended);
  writeFileSync(go, "");
  await done;
  for (const client of [a, b, late]) {
    expect(installs(client)).toEqual([
      { type: "install", package: "scikit-learn", state: "installing", message: expect.stringContaining("scikit-learn") },
      { type: "install", package: "scikit-learn", state: "installed", message: expect.stringContaining(`Installed scikit-learn in ${join(project, ".venv")}.`) },
    ]);
  }
  expect(calls().map((call) => call.replace(/^\d+ /, ""))).toEqual([installed("scikit-learn")]);
  expect(a.types()).not.toContain("runStarted"); // nothing runs by itself

  const after = new FakeClient();
  session.join(after);
  expect(installs(after)).toEqual([]);
});

test("a failed install says why, and can be tried again", async () => {
  writeFileSync(go, "");
  const session = await sessions.open(project, "demo.nb.py");
  const client = new FakeClient();
  session.join(client);
  for (let i = 1; i <= 2; i++) {
    const done = client.next(ended);
    session.apply(client, { type: "install", package: "pandsa" });
    expect(await done).toEqual({ type: "install", package: "pandsa", state: "failed", message: expect.stringMatching(/^pandsa could not be installed\.[^]*no such package/) });
    expect(calls()).toHaveLength(i);
  }
});

// setuptools adds distutils through a .pth file, which Python reads only when it starts. Its own module needs no restart.
test.each([
  ["distutils", "setuptools", true],
  ["setuptools", "setuptools", false],
  ["yaml", "pyyaml", false],
])("installing what a missing %s offers says to restart the kernel only if the offer did", async (module, name, restarts) => {
  writeFileSync(go, "");
  writeFileSync(join(project, "demo.nb.py"), `# %%\nraise ModuleNotFoundError("No module named '${module}'")\n`);
  const session = await sessions.open(project, "demo.nb.py");
  const client = new FakeClient();
  session.join(client);
  const failed = client.next((m) => m.type === "output");
  session.apply(client, { type: "run", cellIds: session.cellIds() });
  const { output } = (await failed) as Extract<ServerBroadcast, { type: "output" }>;
  const offer = output.kind === "error" ? output.install : undefined;
  if (offer === undefined) throw new Error(`no offer in ${JSON.stringify(output)}`);
  expect({ name: offer.package, restarts: offer.message.includes("restart the kernel") }).toEqual({ name, restarts });
  const done = client.next(ended);
  session.apply(client, { type: "install", package: offer.package, restart: offer.restart }); // as the web's offer sends it
  const { message } = (await done) as InstallBroadcast;
  expect(message).toStartWith(`Installed ${name} in ${join(project, ".venv")}. `);
  expect({ restart: message.includes("Restart the kernel, then run the cell again"), now: message.includes("Run the cells that need this now") }).toEqual({ restart: restarts, now: !restarts });
});

const post = (query: [string, string][], init: RequestInit = {}, path = "/api/packages"): Promise<Response> =>
  fetch(new URL(`${path}?${new URLSearchParams(query)}`, server.url), { method: "POST", headers: { authorization: "Bearer secret" }, ...init });

test("POST /api/packages installs into a project without a notebook, and answers with the result", async () => {
  writeFileSync(go, "");
  const good = await post([["project", project], ["cwd", project], ["package", "numpy"], ["package", "polars>=1"]]);
  expect({ status: good.status, text: await good.text() }).toEqual({ status: 200, text: expect.stringContaining("Installed numpy, polars>=1 in ") });
  expect(calls()[0]).toEndWith(installed("numpy polars>=1"));
  const bad = await post([["project", project], ["cwd", project], ["package", "pandsa"]]);
  expect({ status: bad.status, text: await bad.text() }).toEqual({ status: 500, text: expect.stringContaining("no such package") });
});

test("an install that says nothing for longer than Bun's 10 s request timeout still gets its answer", async () => {
  const answer = post([["project", project], ["cwd", project], ["package", "numpy"]]);
  await installing();
  await Bun.sleep(15_000); // Bun notices a timeout only every few seconds
  writeFileSync(go, "");
  expect((await answer).status).toBe(200);
}, 30_000);

test("a request that names no project, folder or package, is a GET or comes from another page installs nothing", async () => {
  writeFileSync(go, "");
  const query: [string, string][] = [["project", project], ["cwd", project], ["package", "numpy"]];
  expect((await post([["project", project], ["cwd", project]])).status).toBe(400);
  expect((await post([["project", "project"], ["cwd", project], ["package", "numpy"]])).status).toBe(400);
  expect((await post([["project", project], ["package", "numpy"]])).status).toBe(400);
  expect((await post([["project", project], ["cwd", "notes"], ["package", "numpy"]])).status).toBe(400);
  expect((await post(query, { method: "GET" })).status).toBe(404);
  expect((await post(query, { headers: {} })).status).toBe(401);
  expect((await post(query, { headers: { cookie: "nb_token=secret", origin: "http://127.0.0.1:1" } })).status).toBe(403);
  expect(calls()).toEqual([]);
});

test("a project folder that is gone is reported as a folder, not as an unreadable notebook", async () => {
  const gone = join(root, "gone");
  const why = `The project folder ${gone} could not be opened (ENOENT: no such file or directory, realpath '${gone}'). Check that it exists and that you can read it, then try again.`;
  const answers = [post([["project", gone], ["cwd", root], ["package", "numpy"]]), post([["project", gone]], {}, "/api/env")];
  for (const answer of answers) expect(await (await answer).text()).toBe(why);
  expect(sessions.open(gone, "demo.nb.py")).rejects.toThrow(new Error(why));
  expect(sessions.unopened(gone, "demo.nb.py")).rejects.toThrow(new Error(why));
});

test.each(["an operation", "a request"])("closing the registry ends an install that %s asked for", async (asked) => {
  if (asked === "a request") {
    sessions.install(project, ["numpy"], project, new AbortController().signal).catch(() => {});
  } else {
    const session = await sessions.open(project, "demo.nb.py");
    session.apply(new FakeClient(), { type: "install", package: "numpy" });
  }
  const pid = await installing();
  expect(process.kill(pid, 0)).toBe(true);
  await sessions.close();
  while (isAlive(pid)) await Bun.sleep(10); // until the system has reaped it
});

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
