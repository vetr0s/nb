import { afterAll, expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "@nb/protocol";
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
  expect(await res.json()).toEqual({ ok: true, pid: process.pid, version: PROTOCOL_VERSION });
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
  const res = await fetch(page("/notebook?project=%2Fp&token=secret&path=a.nb.py"));
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("set-cookie")).toBe("nb_token=secret; HttpOnly; SameSite=Strict; Path=/");
  // The page moves on by itself, so the next request comes from this origin and carries the SameSite=Strict cookie.
  expect(await res.text()).toStartWith('<!doctype html><meta http-equiv="refresh" content="0;url=/notebook?project=%2Fp&amp;path=a.nb.py">');
  const withCookie = await fetch(health, { headers: { cookie: "nb_token=secret" } });
  expect(withCookie.status).toBe(200);
});

/** The body of a GET sent as written, as fetch would resolve `//host` against another host. */
async function rawBody(target: string): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>();
  let got = "";
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port: server.port ?? 0,
    socket: {
      data: (_, chunk) => void (got += chunk.toString()),
      close: () => resolve(got.split("\r\n\r\n").slice(1).join("\r\n\r\n")),
    },
  });
  socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
  return promise;
}

test("a token load of a path that a browser reads as another host moves on to a path of this server", async () => {
  for (const target of ["//evil.example/x", "///evil.example/x", "/\\evil.example/x"]) {
    expect(await rawBody(`${target}?token=secret&path=a.nb.py`)).toContain('content="0;url=/evil.example/x?path=a.nb.py"');
  }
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
  expect(await connect({ cookie: "nb_token=secret", origin: "null" })).toBe("refused"); // a script in an HTML output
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
    const post = await fetch(new URL("/api/health", dev.url), { method: "POST", headers: { cookie: "nb_token=secret", origin: "http://127.0.0.1:5173" } });
    expect(post.status).toBe(404);
  } finally {
    dev.stop(true);
  }
});

// ── Origin on /api ─────────────────────────────────────────────────────────────

/** The status of an /api request that carries the token cookie. */
async function api(method: string, origin?: string, path = "/api/health"): Promise<number> {
  const headers: Record<string, string> = { cookie: "nb_token=secret" };
  if (origin !== undefined) headers.origin = origin;
  return (await fetch(page(path), { method, headers })).status;
}

test("a non-GET API request from another origin is refused even with the token", async () => {
  // Another app on this machine: same host, so the browser sends it the cookie.
  const neighbour = `http://127.0.0.1:${(server.port ?? 0) + 1}`;
  for (const origin of [neighbour, "https://evil.example", "null"]) {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(await api(method, origin)).toBe(403);
  }
  expect(await api("POST", neighbour, "/api/not-a-route")).toBe(403);
});

test("a non-GET API request from the app's own origin, or without an Origin, gets past the check", async () => {
  // No route takes a POST yet, so passing the check means a 404.
  expect(await api("POST", `http://127.0.0.1:${server.port}`)).toBe(404);
  expect(await api("POST", `http://localhost:${server.port}`)).toBe(404);
  expect(await api("POST")).toBe(404);
});

test("a GET on the API is not checked for its origin", async () => {
  expect(await api("GET", "https://evil.example")).toBe(200);
});
