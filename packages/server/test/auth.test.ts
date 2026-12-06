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
