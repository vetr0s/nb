// `server.json` in the user's state folder: how the CLI finds the running
// server (port, token, pid). It is a short-lived handoff between processes,
// not long-term storage (CLAUDE.md core rule 4), and it holds the token, so
// it is written atomically and readable by the owner only.
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ServerInfo {
  readonly port: number;
  readonly token: string;
  readonly pid: number;
}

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
    const { port, token, pid } = data as Record<string, unknown>;
    if (typeof port !== "number" || typeof token !== "string" || typeof pid !== "number") return null;
    return { port, token, pid };
  } catch {
    return null;
  }
}

export async function removeServerInfo(dir: string): Promise<void> {
  await rm(join(dir, "server.json"), { force: true });
}
