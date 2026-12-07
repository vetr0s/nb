// The server as a process of its own: it listens on NB_PORT (7878 unless set),
// records itself in server.json, and closes every notebook on SIGINT or
// SIGTERM. The fixed port is also the lock: of two servers started at once,
// only one gets it, and only that one writes server.json.
import { unpackKernel } from "./kernel/process.ts";
import { createServer, type ServerOptions } from "./server.ts";
import { SessionRegistry } from "./session/registry.ts";
import { removeServerInfo, stateDir, writeServerInfo } from "./state.ts";

export async function serve(allowedOrigins: readonly string[] = []): Promise<void> {
  const token = crypto.randomUUID();
  const sessions = new SessionRegistry();
  const server = listen({ port: wantedPort(), token, allowedOrigins, sessions });
  const dir = stateDir();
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
