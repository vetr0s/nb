// The server as a process of its own: it listens on NB_PORT (7878 unless set),
// records itself in server.json, and closes every notebook on SIGINT or
// SIGTERM. It refuses to run beside the server that server.json records, as nb
// could no longer find that one. Of two servers started at once on one port,
// only one gets it, and only that one writes server.json.
import { indexPath, openIndex } from "./db/projects.ts";
import { unpackKernel } from "./kernel/process.ts";
import { createServer, type ServerOptions } from "./server.ts";
import { SessionRegistry } from "./session/registry.ts";
import { findServer, removeServerInfo, stateDir, writeServerInfo } from "./state.ts";

export async function serve(allowedOrigins: readonly string[] = []): Promise<void> {
  const dir = stateDir();
  // shortcut: two servers started in the same instant on different ports both pass, lock a file if that happens
  const found = await findServer(dir);
  if (found.state === "running") {
    throw new Error(`An nb server is already running on port ${found.info.port} (pid ${found.info.pid}). Stop it with "nb server stop", then try again.`);
  }
  const token = crypto.randomUUID();
  const sessions = new SessionRegistry(openIndex(indexPath(dir)));
  const server = listen({ port: wantedPort(), token, allowedOrigins, sessions });
  await unpackKernel();
  await writeServerInfo(dir, { port: server.port ?? 0, token, pid: process.pid });
  console.log(`nb server on ${server.url} (token in ${dir}/server.json)`);

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void server.stop(true); // no new notebooks or operations while the kernels stop
      void Promise.all([removeServerInfo(dir), sessions.close()]).finally(() => process.exit(0));
    });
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
