import { createServer } from "./server.ts";
import { SessionRegistry } from "./session/registry.ts";
import { removeServerInfo, stateDir, writeServerInfo } from "./state.ts";

const token = crypto.randomUUID();
const sessions = new SessionRegistry();
// The Vite dev server (bun run dev) serves the web app from another port.
const server = createServer({ port: 7878, token, allowedOrigins: ["http://127.0.0.1:5173", "http://localhost:5173"], sessions });
const dir = stateDir();
await writeServerInfo(dir, { port: server.port ?? 7878, token, pid: process.pid });
console.log(`nb server on ${server.url} (token in ${dir}/server.json)`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void server.stop(true); // no new notebooks or operations while the kernels stop
    void Promise.all([removeServerInfo(dir), sessions.close()]).finally(() => process.exit(0));
  });
}
