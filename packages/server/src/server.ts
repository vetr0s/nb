// The nb server: one per user, bound to 127.0.0.1, with every request gated
// on the session token. The token arrives as an `Authorization: Bearer`
// header (the CLI), or as the `nb_token` cookie (the browser). The first page
// load may carry it as `?token=`: the server answers with the cookie
// (HttpOnly, SameSite=Strict) and a redirect that drops the token from the
// URL, so it doesn't linger in history. WebSocket upgrades on /ws also check
// `Origin`: a browser page from another origin is refused even though its
// request would carry the cookie. A request without an Origin (not a
// browser, e.g. the CLI) still needs the token.
import { timingSafeEqual } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Server } from "bun";
import { BlobStore, blobDir, isBlobHash } from "./blobs/store.ts";

export type ServerOptions = {
  port: number;
  token: string;
  /** Extra origins allowed to open the WebSocket, e.g. the Vite dev server. */
  allowedOrigins?: readonly string[];
};

const COOKIE = "nb_token";
const BLOBS = "/api/blobs/";

export function createServer({ port, token, allowedOrigins = [] }: ServerOptions): Server<undefined> {
  const matches = (given: string | null | undefined): boolean => {
    if (given === null || given === undefined) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const authorized = (req: Request): boolean => {
    const header = req.headers.get("authorization");
    if (header?.startsWith("Bearer ") === true && matches(header.slice("Bearer ".length))) return true;
    return matches(cookie(req, COOKIE));
  };

  const server: Server<undefined> = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (req.method === "GET" && !url.pathname.startsWith("/api/") && url.pathname !== "/ws" && url.searchParams.has("token")) {
        return firstPageLoad(url, matches(url.searchParams.get("token")));
      }
      if (!authorized(req)) return new Response("missing or wrong token", { status: 401 });
      if (url.pathname === "/ws") {
        const origin = req.headers.get("origin");
        if (origin !== null && !ownOrigins(srv.port).concat(allowedOrigins).includes(origin)) {
          return new Response(`WebSocket connections from ${origin} are not allowed.`, { status: 403 });
        }
        if (srv.upgrade(req, { data: undefined })) return undefined;
        return new Response("expected a WebSocket upgrade", { status: 400 });
      }
      if (req.method === "GET" && url.pathname === "/api/health") return Response.json({ ok: true });
      if (req.method === "GET" && url.pathname.startsWith(BLOBS)) {
        return blob(url.pathname.slice(BLOBS.length), url.searchParams.get("project") ?? "");
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      // Sessions attach here once the session registry exists (BACKLOG: Session registry and WebSocket).
      message() {},
    },
  });
  return server;
}

/** GET /api/blobs/<sha256>?project=<absolute folder>: the bytes of one blob. */
async function blob(hash: string, project: string): Promise<Response> {
  if (!isAbsolute(project)) return new Response("Add ?project= with the absolute path of the project folder.", { status: 400 });
  const store = new BlobStore(blobDir(project));
  if (!isBlobHash(hash) || !(await store.has(hash))) return new Response("no such blob", { status: 404 });
  // Never the output's own type: an HTML blob opened directly would run as a page of the app.
  return new Response(Bun.file(store.path(hash)), { headers: { "content-type": "application/octet-stream", "x-content-type-options": "nosniff" } });
}

/** Answer a page load that carries ?token=: set the cookie and drop the token from the URL. */
function firstPageLoad(url: URL, valid: boolean): Response {
  if (!valid) return new Response("missing or wrong token", { status: 401 });
  const clean = new URL(url);
  clean.searchParams.delete("token");
  return new Response(null, {
    status: 303,
    headers: {
      location: clean.pathname + clean.search,
      "set-cookie": `${COOKIE}=${url.searchParams.get("token") ?? ""}; HttpOnly; SameSite=Strict; Path=/`,
    },
  });
}

/** The origins the app itself is served from. */
function ownOrigins(port: number | undefined): string[] {
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

function cookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}
