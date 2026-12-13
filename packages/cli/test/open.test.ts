// Drives the real `nb` command without arguments, with its own state folder and a fake browser opener on PATH.
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PROTOCOL_VERSION } from "@nb/protocol";
import { readServerInfo, writeServerInfo, type ServerInfo } from "@nb/server/state";
import { OTHER_VERSION } from "../src/run.ts";

const REPO = resolve(import.meta.dir, "../../..");
const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];

let root: string;
let project: string;
let opened: string;

// nb opens the page only when the server can show it, and a fresh checkout has no build.
beforeAll(() => {
  if (existsSync(join(REPO, "packages/web/dist/index.html"))) return;
  const build = Bun.spawnSync([process.execPath, "run", "build:web"], { cwd: REPO });
  if (build.exitCode !== 0) throw new Error(`bun run build:web failed:\n${build.stderr.toString()}`);
}, 60_000);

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

/** The link that a page sends the browser to, by default the page that the opener got last. */
function link(page = readFileSync(urls().at(-1) ?? "no page was opened", "utf8")): string {
  return (/<a href="([^"]*)">/.exec(page)?.[1] ?? "no link in the page").replaceAll("&amp;", "&");
}

const pages = (): string[] => readdirSync(join(root, "state", "nb")).filter((name) => name.endsWith(".html"));

function notebook(path: string, minutesAgo = 0): void {
  writeFileSync(path, "# %%\nprint(1)\n");
  const time = Date.now() / 1000 - minutesAgo * 60;
  utimesSync(path, time, time);
}

test("nb starts the server and opens its page for the folder's notebook, with the token for the first load", async () => {
  notebook(join(project, "a.nb.py"));
  const { code, out, err } = await nb([]);
  const { port, token } = await server();
  const url = `http://127.0.0.1:${port}/?${new URLSearchParams({ token, project, path: "a.nb.py" })}`;
  expect(link()).toBe(url);
  // A snap browser can't read the hidden state folder, so the terminal gets the link too.
  expect({ code, out, err }).toEqual({ code: 0, out: `Opened a.nb.py in the browser. If it shows no notebook, open ${url}\n`, err: "" });
});

test("the opener gets a file that only this user can read, so the token is in no process's arguments", async () => {
  notebook(join(project, "a.nb.py"));
  await nb([]);
  const { token } = await server();
  const [redirect = "none"] = urls();
  expect({ folder: dirname(redirect), opened: urls().length }).toEqual({ folder: join(root, "state", "nb"), opened: 1 });
  expect(readFileSync(opened, "utf8")).not.toContain(token);
  expect(statSync(redirect).mode & 0o777).toBe(0o600);
  expect(readFileSync(redirect, "utf8")).toContain(`<meta http-equiv="refresh" content="0;url=${link().replaceAll("&", "&amp;")}">`);
});

test("two nb at once each open their own notebook", async () => {
  for (const name of ["one", "two"]) {
    mkdirSync(join(project, name));
    notebook(join(project, name, `${name}.nb.py`));
  }
  const [calls, read] = [join(root, "calls"), join(root, "read")];
  // Each opener reads its page only once both have been called, as a browser may read it late.
  opener(`echo called >> '${calls}'\ni=0\nwhile [ "$(grep -c . '${calls}')" -lt 2 ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i + 1)); done\ncat "$1" >> '${read}'`);
  await nb(["server", "start"]);
  const results = await Promise.all([nb([], join(project, "one")), nb([], join(project, "two"))]);
  expect(results.map(({ code, err }) => ({ code, err }))).toEqual([{ code: 0, err: "" }, { code: 0, err: "" }]);
  // nb counts an opener still running after 2 s as opened, so a slow machine may read the pages after nb exits.
  const links = (): string[] => (existsSync(read) ? readFileSync(read, "utf8").split("\n").filter((line) => line !== "") : []);
  while (links().length < 2) await Bun.sleep(10);
  expect(links().map((page) => new URL(link(page)).searchParams.get("path")).sort()).toEqual(["one/one.nb.py", "two/two.nb.py"]);
});

test("the server deletes the pages that nb opened when it stops, and those a crash left when it starts", async () => {
  notebook(join(project, "a.nb.py"));
  await nb([]);
  expect(pages()).toHaveLength(1);
  expect((await nb(["server", "stop"])).code).toBe(0);
  expect(pages()).toEqual([]);
  const state = join(root, "state", "nb");
  writeFileSync(join(state, "open-1.html"), "");
  writeFileSync(join(state, "open.html"), ""); // the one page of an older nb
  expect((await nb(["server", "start"])).code).toBe(0);
  expect(pages()).toEqual([]);
});

test("in a project's subfolder, nb opens the notebook there that changed last, by its path in the project", async () => {
  const sub = join(project, "sub");
  notebook(join(sub, "b.nb.py"), 2);
  notebook(join(sub, "c.nb.py"), 1);
  notebook(join(sub, "d.nb.py"), 3);
  notebook(join(project, "e.nb.py")); // not in the current folder
  notebook(join(sub, "f.py"));
  mkdirSync(join(sub, "g.nb.py"));
  expect(await nb([], sub)).toEqual({ code: 0, out: `Opened c.nb.py in the browser. If it shows no notebook, open ${link()}\n`, err: "" });
  expect(Object.fromEntries(new URL(link()).searchParams)).toMatchObject({ project, path: "sub/c.nb.py" });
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

test("an opener that runs the browser in the foreground, as xdg-open does without a desktop, doesn't keep nb waiting", async () => {
  const pid = join(root, "opener.pid");
  opener(`printf '%s\\n' "$@" >> '${opened}'\necho $$ > '${pid}'\nexec sleep 30`);
  notebook(join(project, "a.nb.py"));
  await nb(["server", "start"]);
  const start = Date.now();
  try {
    const { code, out, err } = await nb([]);
    expect({ code, out, err }).toEqual({ code: 0, out: `Opened a.nb.py in the browser. If it shows no notebook, open ${link()}\n`, err: "" });
    expect(Date.now() - start).toBeLessThan(5000);
  } finally {
    process.kill(Number(readFileSync(pid, "utf8")));
  }
}, 15_000);

test("under bun run dev, nb opens the notebook on the page that Vite serves, not the server's built one", async () => {
  notebook(join(project, "a.nb.py"));
  // The server's own page is old or missing under dev, and doesn't matter. Vite passes the health check on to it.
  const health = (req: Request): Response =>
    new URL(req.url).pathname === "/api/health" && req.headers.get("authorization") === "Bearer t"
      ? Response.json({ ok: true, pid: process.pid, version: PROTOCOL_VERSION })
      : new Response("not found", { status: 404 });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: health });
  const vite = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: health });
  const state = join(root, "state", "nb");
  await writeServerInfo(state, { port: server.port ?? 0, token: "t", pid: process.pid, page: vite.url.origin });
  try {
    const url = `${vite.url.origin}/?${new URLSearchParams({ token: "t", project, path: "a.nb.py" })}`;
    expect(await nb([])).toEqual({ code: 0, out: `Opened a.nb.py in the browser. If it shows no notebook, open ${url}\n`, err: "" });
    expect(link()).toBe(url);
  } finally {
    await Promise.all([server.stop(true), vite.stop(true)]);
    rmSync(state, { recursive: true }); // it names this process, which "nb server stop" must not end
  }
});

test("under bun run dev, nb opens the server's own page when Vite's port doesn't lead to this server", async () => {
  notebook(join(project, "a.nb.py"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => (new URL(req.url).pathname === "/api/health" ? Response.json({ ok: true, pid: process.pid, version: PROTOCOL_VERSION }) : new Response("<!doctype html>nb")),
  });
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const nothing = closed.url.origin;
  await closed.stop(true);
  // Nothing on the port, another app that took it from Vite, and a Vite that passes requests to another nb server.
  const otherApp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<!doctype html>another app") });
  const otherNb = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: true, pid: process.pid + 1, version: PROTOCOL_VERSION }) });
  const state = join(root, "state", "nb");
  try {
    for (const page of [nothing, otherApp.url.origin, otherNb.url.origin]) {
      await writeServerInfo(state, { port: server.port ?? 0, token: "t", pid: process.pid, page });
      const url = `http://127.0.0.1:${server.port}/?${new URLSearchParams({ token: "t", project, path: "a.nb.py" })}`;
      expect({ page, ...(await nb([])) }).toEqual({ page, code: 0, out: `Opened a.nb.py in the browser. If it shows no notebook, open ${url}\n`, err: "" });
      expect(link()).toBe(url);
    }
  } finally {
    await Promise.all([server.stop(true), otherApp.stop(true), otherNb.stop(true)]);
    rmSync(state, { recursive: true }); // it names this process, which "nb server stop" must not end
  }
});

test("a server that can't show the page is reported, and no browser opens", async () => {
  notebook(join(project, "a.nb.py"));
  const unbuilt = 'The web app has not been built. Run "bun run build:web", then try again.';
  for (const [body, said] of [["not found", OTHER_VERSION], [unbuilt, unbuilt]]) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => (new URL(req.url).pathname === "/api/health" ? Response.json({ ok: true, pid: process.pid, version: PROTOCOL_VERSION }) : new Response(body, { status: 404 })),
    });
    const state = join(root, "state", "nb");
    await writeServerInfo(state, { port: server.port ?? 0, token: "t", pid: process.pid });
    try {
      expect(await nb([])).toEqual({ code: 1, out: "", err: `nb: ${said}\n` });
      expect(urls()).toEqual([]);
    } finally {
      await server.stop(true);
      rmSync(state, { recursive: true }); // it names this process, which "nb server stop" must not end
    }
  }
});
