// The dev proxy of vite.config.ts, between Vite and a real nb server (#110).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { PROTOCOL_VERSION, type ServerBroadcast } from "@nb/protocol";
import { SessionRegistry } from "@nb/server/registry";
import { createServer as createNbServer } from "@nb/server/server";
import { createServer as createVite, type ViteDevServer } from "vite";
import config, { nbProxy } from "../vite.config.ts";

const TOKEN = "proxy-test-token";
const COOKIE = `nb_token=${TOKEN}`;
const sessions = new SessionRegistry();
let nb: ReturnType<typeof createNbServer>;
let vite: ViteDevServer;
let page: string;

beforeAll(async () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port ?? 0;
  await probe.stop(true);
  page = `http://127.0.0.1:${port}`;
  nb = createNbServer({ port: 0, token: TOKEN, allowedOrigins: [page], sessions });
  vite = await createVite({
    root: join(import.meta.dir, ".."),
    configFile: false,
    logLevel: "error",
    server: { ...config.server, port, strictPort: true, proxy: nbProxy(nb.port ?? 0) },
  });
  await vite.listen();
});

afterAll(async () => {
  await vite.close();
  await nb.stop(true);
  await sessions.close();
});

function socket(origin: string): WebSocket {
  const url = `${page.replace("http:", "ws:")}/ws?project=/nonexistent&path=a.nb.py`;
  return new WebSocket(url, { headers: { cookie: COOKIE, origin } } as unknown as string[]);
}

test("Vite fails rather than move off the port that the dev server's link and allowed origins name", async () => {
  expect(config.server?.port).toBe(5173);
  let held: ReturnType<typeof Bun.serve> | undefined;
  try {
    held = Bun.serve({ hostname: "127.0.0.1", port: 5173, fetch: () => new Response() });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err; // taken already, as by a running bun run dev
  }
  const dev = await createVite({ root: join(import.meta.dir, ".."), configFile: false, logLevel: "silent", server: config.server });
  try {
    await expect(dev.listen()).rejects.toThrow("Port 5173 is already in use");
  } finally {
    await dev.close();
    await held?.stop(true);
  }
});

test("through Vite, a token page load sets the cookie and drops the token from the URL", async () => {
  const res = await fetch(`${page}/?token=${TOKEN}&project=%2Fp`);
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('content="0;url=/?project=%2Fp"');
  expect(res.headers.get("set-cookie")).toContain(COOKIE);
});

test("through Vite, /ws and /api keep the page's Origin", async () => {
  const own = socket(page);
  const first = await new Promise<ServerBroadcast>((resolve) => {
    own.onmessage = (event) => resolve(JSON.parse(String(event.data)));
  });
  expect(first).toMatchObject({ type: "openFailed", message: expect.stringContaining("/nonexistent could not be opened") });

  const foreign = socket("http://127.0.0.1:1");
  const seen: string[] = [];
  foreign.onopen = () => seen.push("open");
  foreign.onmessage = (event) => seen.push(String(event.data));
  await new Promise((resolve) => foreign.addEventListener("close", resolve));
  expect(seen).toEqual([]);

  // Vite answers any path it doesn't proxy with index.html and a 200, so check the body.
  const health = await fetch(`${page}/api/health`, { headers: { cookie: COOKIE } });
  expect(await health.json()).toEqual({ ok: true, pid: process.pid, version: PROTOCOL_VERSION });

  const install = await fetch(`${page}/api/packages?project=/nonexistent`, {
    method: "POST",
    headers: { cookie: COOKIE, origin: "http://127.0.0.1:1" },
  });
  expect(install.status).toBe(403);
});
