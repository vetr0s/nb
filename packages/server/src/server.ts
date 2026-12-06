// The nb server: one per user, bound to 127.0.0.1, with every request gated on
// the session token. Sessions, kernels, SQLite and blobs hang off this later.
import { timingSafeEqual } from "node:crypto";
import type { Server } from "bun";

export type ServerOptions = { port: number; token: string };

export function createServer({ port, token }: ServerOptions): Server<undefined> {
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (req: Request): boolean => {
    const given = Buffer.from(req.headers.get("authorization") ?? "");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req) {
      if (!authorized(req)) return new Response("missing or wrong token", { status: 401 });
      const { pathname } = new URL(req.url);
      if (req.method === "GET" && pathname === "/api/health") return Response.json({ ok: true });
      return new Response("not found", { status: 404 });
    },
  });
}
