// `nb server start|stop|status`. server.json says where the server should be,
// but a crash leaves it behind and the system reuses pids. So a server counts
// as running only when its process is alive and /api/health takes its token,
// and only then is its pid sent a signal.
//
// `start` runs this same program again, detached, as `nb server run`. That
// action is internal: it is the server process, and its output goes to
// server.log next to server.json.
import { spawn } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readServerInfo, stateDir, type ServerInfo } from "@nb/server/state";

const HEALTH_TIMEOUT_MS = 2000;
const START_TIMEOUT_MS = 10_000;
/** How long another server that took the port first has to write server.json. */
const LOST_RACE_MS = 1000;
/** Kernels get 2 s to exit, after their notebooks are saved. */
const STOP_TIMEOUT_MS = 10_000;
const POLL_MS = 50;

type Found =
  | { readonly state: "running" | "silent"; readonly info: ServerInfo }
  | { readonly state: "stopped" };

/** Run one action. Resolves to the exit code. */
export async function serverCommand(action: string | undefined): Promise<number> {
  switch (action) {
    case "start": {
      const { info, started } = await startServer();
      console.log(`nb server ${started ? "started" : "is already running"} on ${where(info)}.`);
      return 0;
    }
    case "stop": {
      const pid = await stopServer();
      console.log(pid === null ? "nb server is not running." : `nb server stopped (pid ${pid}).`);
      return 0;
    }
    case "status": {
      const found = await findServer();
      if (found.state === "silent") throw silent(found.info);
      console.log(found.state === "running" ? `nb server is running on ${where(found.info)}.` : 'nb server is not running. Start it with "nb server start".');
      return found.state === "running" ? 0 : 1;
    }
    case "run": {
      const { serve } = await import("@nb/server/serve");
      await serve();
      return 0;
    }
    default:
      throw new Error(`"nb server" needs one of its actions. Run nb server start|stop|status.`);
  }
}

async function findServer(): Promise<Found> {
  const info = await readServerInfo(stateDir());
  if (info === null || !isAlive(info.pid)) return { state: "stopped" };
  return { state: (await answers(info)) ? "running" : "silent", info };
}

/** The running server, started if there is none. `started` is false when another process started it. */
async function startServer(): Promise<{ info: ServerInfo; started: boolean }> {
  const before = await findServer();
  if (before.state === "running") return { info: before.info, started: false };

  const dir = stateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logPath = join(dir, "server.log");
  // shortcut: the log is never trimmed, rotate it here if kernels that print a lot make it large
  const log = openSync(logPath, "a", 0o600);
  const logStart = fstatSync(log).size;
  const program = Bun.isStandaloneExecutable ? [] : [Bun.main];
  // In the state folder, so the server doesn't depend on the folder it was started from.
  const child = spawn(process.execPath, [...program, "server", "run"], { cwd: dir, detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  child.unref();

  let deadline = Date.now() + START_TIMEOUT_MS;
  child.once("exit", () => (deadline = Math.min(deadline, Date.now() + LOST_RACE_MS)));
  while (Date.now() < deadline) {
    const found = await findServer();
    if (found.state === "running") return { info: found.info, started: found.info.pid === child.pid };
    await Bun.sleep(POLL_MS);
  }
  child.kill();
  const said = readFileSync(logPath).subarray(logStart).toString().trim();
  throw new Error(`The server could not start. Fix the problem below, then try again. The log is ${logPath}.\n${said || "It did not answer in time."}`);
}

/** Stop the server and wait until it is gone. Resolves to its pid, or null when none was running. */
async function stopServer(): Promise<number | null> {
  const found = await findServer();
  if (found.state === "stopped") return null;
  if (found.state === "silent") throw silent(found.info);
  const { pid } = found.info;
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (isAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`The server (pid ${pid}) is still stopping. Wait for it, or end it with "kill -9 ${pid}".`);
    await Bun.sleep(POLL_MS);
  }
  return pid;
}

function silent({ pid, port }: ServerInfo): Error {
  return new Error(`The recorded server (pid ${pid}) does not answer on port ${port}. Check what it is with "ps -p ${pid}". If it is nb, end it with "kill ${pid}". Then run "nb server start".`);
}

function where({ port, pid }: ServerInfo): string {
  return `http://127.0.0.1:${port} (pid ${pid})`;
}

/** False for another user's process too: the server runs as this user. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function answers({ port, token }: ServerInfo): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}
