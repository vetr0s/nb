import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readServerInfo, removeServerInfo, stateDir, writeServerInfo } from "../src/state.ts";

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

test("rewriting narrows a file that was left world-readable", async () => {
  const dir = temp();
  await writeServerInfo(dir, { port: 1, token: "a", pid: 1 });
  const { chmodSync } = await import("node:fs");
  chmodSync(join(dir, "server.json"), 0o644);
  await writeServerInfo(dir, { port: 2, token: "b", pid: 2 });
  expect(statSync(join(dir, "server.json")).mode & 0o777).toBe(0o600);
  expect(await readServerInfo(dir)).toEqual({ port: 2, token: "b", pid: 2 });
});

test("missing, broken or incomplete files read as no server", async () => {
  const dir = temp();
  expect(await readServerInfo(dir)).toBeNull();
  await writeServerInfo(dir, { port: 1, token: "a", pid: 1 });
  writeFileSync(join(dir, "server.json"), "{not json");
  expect(await readServerInfo(dir)).toBeNull();
  writeFileSync(join(dir, "server.json"), JSON.stringify({ port: "7878", token: "a", pid: 1 }));
  expect(await readServerInfo(dir)).toBeNull();
  await removeServerInfo(dir);
  expect(await readServerInfo(dir)).toBeNull();
});

test("the state folder follows XDG_STATE_HOME, else ~/.local/state", () => {
  expect(stateDir({ XDG_STATE_HOME: "/x/state" })).toBe("/x/state/nb");
  expect(stateDir({})).toBe(join(homedir(), ".local", "state", "nb"));
});
