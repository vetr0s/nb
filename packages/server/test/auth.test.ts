import { afterAll, expect, test } from "bun:test";
import { createServer } from "../src/server.ts";

const server = createServer({ port: 0, token: "secret" });
const health = new URL("/api/health", server.url);
afterAll(() => server.stop(true));

test("binds loopback only", () => {
  expect(server.hostname).toBe("127.0.0.1");
});

test("rejects a request without a token", async () => {
  expect((await fetch(health)).status).toBe(401);
});

test("rejects a wrong token", async () => {
  const res = await fetch(health, { headers: { authorization: "Bearer nope" } });
  expect(res.status).toBe(401);
});

test("accepts the right token", async () => {
  const res = await fetch(health, { headers: { authorization: "Bearer secret" } });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

// ── first page load, cookie, WebSocket ─────────────────────────────────────────

const page = (path: string): URL => new URL(path, server.url);
const wsUrl = (): string => new URL("/ws", server.url).href.replace(/^http/, "ws");

/** Open a WebSocket and report whether it opened, or the close/error it got. */
function connect(headers: Record<string, string>): Promise<"open" | "refused"> {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl(), { headers } as unknown as string[]);
    ws.onopen = () => {
      ws.close();
      resolve("open");
    };
    ws.onerror = () => resolve("refused");
  });
}

test("the first page load may carry the token: it becomes an HttpOnly cookie and leaves the URL", async () => {
  const res = await fetch(page("/notebook?path=a.nb.py&token=secret"), { redirect: "manual" });
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/notebook?path=a.nb.py");
  expect(res.headers.get("set-cookie")).toBe("nb_token=secret; HttpOnly; SameSite=Strict; Path=/");
  const withCookie = await fetch(health, { headers: { cookie: "nb_token=secret" } });
  expect(withCookie.status).toBe(200);
});

test("a wrong token in the URL is refused, and the API never takes the token from the URL", async () => {
  expect((await fetch(page("/?token=nope"), { redirect: "manual" })).status).toBe(401);
  expect((await fetch(page("/api/health?token=secret"))).status).toBe(401);
});

test("a wrong cookie is refused", async () => {
  expect((await fetch(health, { headers: { cookie: "nb_token=nope" } })).status).toBe(401);
});

test("a WebSocket without the token is refused", async () => {
  const res = await fetch(new URL("/ws", server.url), { headers: { upgrade: "websocket", connection: "Upgrade" } });
  expect(res.status).toBe(401);
  expect(await connect({})).toBe("refused");
});

test("a WebSocket from another origin is refused even with the token", async () => {
  const res = await fetch(new URL("/ws", server.url), {
    headers: { cookie: "nb_token=secret", origin: "https://evil.example", upgrade: "websocket", connection: "Upgrade" },
  });
  expect(res.status).toBe(403);
  expect(await connect({ cookie: "nb_token=secret", origin: "https://evil.example" })).toBe("refused");
});

test("a WebSocket from the app's own origin, or a client without an Origin, connects with the token", async () => {
  expect(await connect({ cookie: "nb_token=secret", origin: `http://127.0.0.1:${server.port}` })).toBe("open");
  expect(await connect({ cookie: "nb_token=secret", origin: `http://localhost:${server.port}` })).toBe("open");
  expect(await connect({ authorization: "Bearer secret" })).toBe("open");
});

test("extra allowed origins (the Vite dev server) can connect", async () => {
  const dev = createServer({ port: 0, token: "secret", allowedOrigins: ["http://127.0.0.1:5173"] });
  try {
    const url = new URL("/ws", dev.url).href.replace(/^http/, "ws");
    const opened = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(url, { headers: { cookie: "nb_token=secret", origin: "http://127.0.0.1:5173" } } as unknown as string[]);
      ws.onopen = () => {
        ws.close();
        resolve(true);
      };
      ws.onerror = () => resolve(false);
    });
    expect(opened).toBe(true);
  } finally {
    dev.stop(true);
  }
});
