import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { findServer, readServerInfo, removeServerInfo, stateDir, writeServerInfo } from "../src/state.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "nb-state-"));
  dirs.push(dir);
  return join(dir, "nb");
}

test("server.json holds port, token and pid, readable by the owner only", async () => {
  const dir = temp();
  await writeServerInfo(dir, { port: 7878, token: "t0k", pid: 42 });
  expect(await readServerInfo(dir)).toEqual({ port: 7878, token: "t0k", pid: 42 });
  expect(statSync(join(dir, "server.json")).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
});

test("rewriting narrows a file that was left world-readable, also its temp file (#111)", async () => {
  const dir = temp();
  await writeServerInfo(dir, { port: 1, token: "a", pid: 1 });
  chmodSync(join(dir, "server.json"), 0o644);
  const left = join(dir, `server.json.${process.pid}.tmp`); // as a crash before the rename leaves it
  writeFileSync(left, "");
  chmodSync(left, 0o644);
  await writeServerInfo(dir, { port: 2, token: "b", pid: 2 });
  expect(statSync(join(dir, "server.json")).mode & 0o777).toBe(0o600);
  expect(await readServerInfo(dir)).toEqual({ port: 2, token: "b", pid: 2 });
  expect(existsSync(left)).toBe(false); // else the write used another temp name and the case above went untested
});

test("missing, broken or incomplete files read as no server", async () => {
  const dir = temp();
  expect(await readServerInfo(dir)).toBeNull();
  await writeServerInfo(dir, { port: 1, token: "a", pid: 1 });
  writeFileSync(join(dir, "server.json"), "{not json");
  expect(await readServerInfo(dir)).toBeNull();
  writeFileSync(join(dir, "server.json"), JSON.stringify({ port: "7878", token: "a", pid: 1 }));
  expect(await readServerInfo(dir)).toBeNull();
});

test("a server removes its own server.json, never another server's", async () => {
  const dir = temp();
  await removeServerInfo(dir); // nothing there is fine
  const other = { port: 1, token: "a", pid: process.pid + 1 };
  await writeServerInfo(dir, other);
  await removeServerInfo(dir);
  expect(await readServerInfo(dir)).toEqual(other);
  await writeServerInfo(dir, { ...other, pid: process.pid });
  await removeServerInfo(dir);
  expect(existsSync(join(dir, "server.json"))).toBe(false);
});

test("a program that never ends its answer is silent, and doesn't hang the check", async () => {
  const dir = temp();
  const endless = () => new Response(new ReadableStream({ start: (body) => body.enqueue(new TextEncoder().encode("{")) }));
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: endless });
  const info = { port: other.port ?? 0, token: "a", pid: process.pid };
  await writeServerInfo(dir, info);
  expect(await findServer(dir)).toEqual({ state: "silent", info });
  await other.stop(true);
}, 10_000);

test("a server that waits for a locked database before it answers is still running", async () => {
  const dir = temp();
  const busy = async (): Promise<Response> => {
    await Bun.sleep(5000); // SQLite's busy timeout
    return Response.json({ pid: process.pid });
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: busy });
  const info = { port: server.port ?? 0, token: "a", pid: process.pid };
  await writeServerInfo(dir, info);
  expect(await findServer(dir)).toEqual({ state: "running", info, version: undefined });
  await server.stop(true);
}, 10_000);

test("the state folder follows XDG_STATE_HOME, else ~/.local/state", () => {
  expect(stateDir({ XDG_STATE_HOME: "/x/state" })).toBe("/x/state/nb");
  expect(stateDir({})).toBe(join(homedir(), ".local", "state", "nb"));
});
