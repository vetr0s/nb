// `nb server start|stop|status`. The recorded pid is sent a signal only when
// `findServer` says that it is a running nb server. Every command refuses a
// server of another version, except `stop`, which is how to replace it.
//
// `start` runs this same program again, detached, as `nb server run`. That
// action is internal: it is the server process, and its output goes to
// server.log next to server.json.
import { spawn } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@nb/protocol";
import { findServer, isAlive, stateDir, type FoundServer, type ServerInfo } from "@nb/server/state";

/** The new server may wait up to 6 s for one recorded after our look, and then up to 5 s for a locked index.db. */
const START_TIMEOUT_MS = 15_000;
/** How long another server that took the port first has to write server.json. Several looks of START_ANSWER_MS must fit. */
const LOST_RACE_MS = 3000;
/** Short, as a wait for the old server's answer would miss the new one's server.json. */
const START_ANSWER_MS = 500;
/** Kernels get 2 s to exit, after their notebooks are saved. */
const STOP_TIMEOUT_MS = 10_000;
const POLL_MS = 50;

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
      const found = await findServer(stateDir());
      if (found.state === "silent") throw silent(found.info);
      console.log(found.state === "running" ? `nb server is running on ${where(sameVersion(found))}.` : 'nb server is not running. Start it with "nb server start".');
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

/** The running server, started if there is none. `started` is false when another process started it. */
export async function startServer(): Promise<{ info: ServerInfo; started: boolean }> {
  const dir = stateDir();
  const before = await findServer(dir);
  if (before.state === "running") return { info: sameVersion(before), started: false };

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logPath = join(dir, "server.log");
  // shortcut: the log is never trimmed, rotate it here if kernels that print a lot make it large
  const log = openSync(logPath, "a", 0o600);
  const logStart = fstatSync(log).size;
  const program = Bun.isStandaloneExecutable ? [] : [Bun.main];
  // In the state folder, so the server doesn't depend on the folder it was started from.
  // NB_SILENT_PID spares it a second wait for the silent server that we already waited for.
  const env = { ...process.env, NB_SILENT_PID: before.state === "silent" ? String(before.info.pid) : "" };
  const child = spawn(process.execPath, [...program, "server", "run"], { cwd: dir, env, detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  child.unref();

  const old = before.state === "silent" ? before.info.token : undefined;
  let deadline = Date.now() + START_TIMEOUT_MS;
  child.once("exit", () => (deadline = Math.min(deadline, Date.now() + LOST_RACE_MS)));
  while (Date.now() < deadline) {
    let found = await findServer(dir, START_ANSWER_MS);
    // A new server gets a look until the deadline. A busy one answers late, and ours may have lost the port to it.
    if (found.state === "silent" && found.info.token !== old) found = await findServer(dir, Math.max(0, deadline - Date.now()));
    if (found.state === "running" && found.version !== PROTOCOL_VERSION) child.kill(); // sameVersion throws, and ours may still be starting
    if (found.state === "running") return { info: sameVersion(found), started: found.info.pid === child.pid };
    await Bun.sleep(POLL_MS);
  }
  child.kill();
  const said = readFileSync(logPath).subarray(logStart).toString().trim();
  throw new Error(`The server could not start. Fix the problem below, then try again. The log is ${logPath}.\n${said || "It did not answer in time."}`);
}

/** Stop the server and wait until it is gone. Resolves to its pid, or null when none was running. */
async function stopServer(): Promise<number | null> {
  const found = await findServer(stateDir());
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

/** The server's info, unless it is of another nb, which could leave a command waiting for a reply it never sends. */
function sameVersion({ info, version }: Extract<FoundServer, { state: "running" }>): ServerInfo {
  if (version === PROTOCOL_VERSION) return info;
  const server = version === undefined ? "an older nb that reports no version" : `nb version ${version}`;
  throw new Error(`The running server is ${server}, and this nb is version ${PROTOCOL_VERSION}. Run "nb server stop", then try again.`);
}

function silent({ pid, port }: ServerInfo): Error {
  return new Error(`The recorded server (pid ${pid}) does not answer on port ${port}. Check what it is with "ps -p ${pid}". If it is nb, end it with "kill ${pid}". Then run "nb server start".`);
}

function where({ port, pid }: ServerInfo): string {
  return `http://127.0.0.1:${port} (pid ${pid})`;
}
