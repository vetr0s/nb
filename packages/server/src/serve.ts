// The server as a process of its own: it listens on NB_PORT (7878 unless set),
// records itself in server.json, and closes every notebook on SIGINT or
// SIGTERM. It refuses to run beside the server that server.json records, as nb
// could no longer find that one. NB_SILENT_PID names a recorded server that the
// `nb` starting this one already waited for, so it isn't asked again.
// Of two servers started at once on one port, only one gets it, and only that
// one writes server.json.
import type { Database } from "bun:sqlite";
import { indexPath, openIndex } from "./db/projects.ts";
import { unpackKernel } from "./kernel/process.ts";
import { createServer, type ServerOptions } from "./server.ts";
import { SessionRegistry } from "./session/registry.ts";
import { findServer, readServerInfo, removeOpenPages, removeServerInfo, stateDir, writeServerInfo, type ServerInfo } from "./state.ts";

/** `page` is the origin that `nb` opens notebooks on, when it isn't this server's. */
export async function serve(allowedOrigins: readonly string[] = [], page?: string): Promise<ServerInfo> {
  const dir = stateDir();
  // shortcut: two servers started in the same instant on different ports both pass, lock a file if that happens
  const found = (await readServerInfo(dir))?.pid === Number(process.env.NB_SILENT_PID) ? undefined : await findServer(dir);
  if (found?.state === "running") {
    throw new Error(`An nb server is already running on port ${found.info.port} (pid ${found.info.pid}). Stop it with "nb server stop", then try again.`);
  }
  const token = crypto.randomUUID();
  const sessions = new SessionRegistry(openIndexOrMemory(indexPath(dir)));
  const server = listen({ port: wantedPort(), token, allowedOrigins, sessions });
  await unpackKernel();
  const info: ServerInfo = { port: server.port ?? 0, token, pid: process.pid, page };
  await removeOpenPages(dir); // before server.json, as no page can hold our token yet
  await writeServerInfo(dir, info);
  console.log(`nb server on ${server.url} (token in ${dir}/server.json)`);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void server.stop(true); // no new notebooks or operations while the kernels stop
      void Promise.all([removeServerInfo(dir), sessions.close()]).finally(() => process.exit(0));
    });
  }
  return info;
}

/** Only logged when it fails, as the list must not keep a notebook from opening. */
function openIndexOrMemory(path: string): Database {
  try {
    return openIndex(path);
  } catch (err) {
    const fix = 'To fix it, update nb if a newer one wrote the file, or else move the file away. Then run "nb server stop".';
    console.error(`${path} could not be opened (${(err as Error).message}). nb ls lists only the projects opened while this server runs. ${fix}`);
    return openIndex(":memory:");
  }
}

function listen(options: ServerOptions): ReturnType<typeof createServer> {
  try {
    return createServer(options);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    throw new Error(`Port ${options.port} is in use by another program. Stop that program, or set NB_PORT to a free port, then try again.`);
  }
}

function wantedPort(): number {
  const text = process.env.NB_PORT ?? "7878";
  if (!/^\d+$/.test(text) || Number(text) > 65535) {
    throw new Error(`NB_PORT is "${text}", which is not a port. Set it to a number up to 65535, or unset it, then try again.`);
  }
  return Number(text);
}
