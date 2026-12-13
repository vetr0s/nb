// `server.json` in the user's state folder: how the CLI finds the running
// server (port, token, pid, page). It is a short-lived handoff between processes,
// not long-term storage (CLAUDE.md core rule 4), and it holds the token, so
// it is written atomically and readable by the owner only. The pages that `nb`
// hands the browser hold the token too. A server deletes them as it starts and stops.
//
// A crash leaves the file behind and the system reuses pids. So a server counts
// as running only when its process is alive and /api/health takes its token and
// answers with its pid.
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { isMissing } from "./blobs/store.ts";

/** A server answers nothing while it waits for a locked database, which takes up to 5 s. */
const HEALTH_TIMEOUT_MS = 6000;

export interface ServerInfo {
  readonly port: number;
  readonly token: string;
  readonly pid: number;
  /** The origin that serves the web app when this server's own build isn't the one to show: Vite's under `bun run dev`. */
  readonly page?: string;
}

/** `version` is the one `/api/health` reports, undefined from a server that predates it. */
export type FoundServer =
  | { readonly state: "running"; readonly info: ServerInfo; readonly version: number | undefined }
  | { readonly state: "silent"; readonly info: ServerInfo }
  | { readonly state: "stopped" };

/** `$XDG_STATE_HOME/nb`, or `~/.local/state/nb`. */
export function stateDir(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_STATE_HOME !== undefined && env.XDG_STATE_HOME !== "" ? env.XDG_STATE_HOME : join(homedir(), ".local", "state");
  return join(base, "nb");
}

export async function writeServerInfo(dir: string, info: ServerInfo): Promise<void> {
  await writeStateFile(dir, "server.json", `${JSON.stringify(info)}\n`);
}

/** Write a file in the state folder atomically, readable by the owner only. */
export async function writeStateFile(dir: string, name: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, text, { mode: 0o600 });
  await chmod(temp, 0o600); // in case the file already existed with a wider mode
  await rename(temp, path);
}

/** The recorded server, or null when there is none or the file is unreadable. */
export async function readServerInfo(dir: string): Promise<ServerInfo | null> {
  try {
    const data: unknown = JSON.parse(await readFile(join(dir, "server.json"), "utf8"));
    if (typeof data !== "object" || data === null) return null;
    const { port, token, pid, page } = data as Record<string, unknown>;
    if (typeof port !== "number" || typeof token !== "string" || typeof pid !== "number") return null;
    return typeof page === "string" ? { port, token, pid, page } : { port, token, pid };
  } catch {
    return null;
  }
}

/** Remove server.json and the pages that hold its token, unless it records another process. */
export async function removeServerInfo(dir: string): Promise<void> {
  if ((await readServerInfo(dir))?.pid !== process.pid) return;
  await Promise.all([rm(join(dir, "server.json"), { force: true }), removeOpenPages(dir)]);
}

/** Write the page that `nb` hands the browser opener. One per run, so two at once each open their own notebook. Resolves to its path. */
export async function writeOpenPage(dir: string, html: string): Promise<string> {
  const name = `open-${process.pid}.html`;
  await writeStateFile(dir, name, html);
  return join(dir, name);
}

/** Remove every run's page, and the one page of an older nb. They outlive the opener, as a browser may read them late. */
export async function removeOpenPages(dir: string): Promise<void> {
  const names = await readdir(dir).catch((err: unknown) => (isMissing(err) ? [] : Promise.reject(err)));
  await Promise.all(names.filter((name) => /^open(-\d+)?\.html$/.test(name)).map((name) => rm(join(dir, name), { force: true })));
}

/** The recorded server: `silent` when its pid is alive but doesn't answer as nb. */
export async function findServer(dir: string, timeoutMs = HEALTH_TIMEOUT_MS): Promise<FoundServer> {
  const info = await readServerInfo(dir);
  if (info === null || !isAlive(info.pid)) return { state: "stopped" };
  const health = await askHealth(info, timeoutMs);
  if (health === null) return { state: "silent", info };
  return { state: "running", info, version: typeof health.version === "number" ? health.version : undefined };
}

/** False for another user's process too: the server runs as this user. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Send the server a request without a body, at its own port unless `origin` is a proxy to it. Not with fetch, which would send the token to HTTP_PROXY. */
export function askServer(
  { port, token }: ServerInfo,
  path: string,
  { origin = `http://127.0.0.1:${port}`, ...options }: { method?: "POST"; signal?: AbortSignal; origin?: string } = {},
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    request(`${origin}${path}`, { ...options, headers: { authorization: `Bearer ${token}` } }, resolve).on("error", reject).end();
  });
}

/** Whether `origin` leads to this server, as Vite's page does under `bun run dev` while no other app holds its port. */
export async function leadsHere(info: ServerInfo, origin: string): Promise<boolean> {
  return (await askHealth(info, HEALTH_TIMEOUT_MS, origin)) !== null;
}

/** The health answer, or null when it isn't nb's for this pid. */
async function askHealth(info: ServerInfo, timeoutMs: number, origin?: string): Promise<{ version?: unknown } | null> {
  try {
    const res = await askServer(info, "/api/health", { signal: AbortSignal.timeout(timeoutMs), origin });
    const body = (await json(res)) as { pid?: unknown; version?: unknown } | null;
    return res.statusCode === 200 && body?.pid === info.pid ? body : null;
  } catch {
    return null;
  }
}
