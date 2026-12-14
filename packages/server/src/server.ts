// The nb server: one per user, bound to 127.0.0.1, with every request gated
// on the session token. The token arrives as an `Authorization: Bearer`
// header (the CLI), or as the `nb_token` cookie (the browser). The first page
// load may carry it as `?token=`: the server answers with the cookie
// (HttpOnly, SameSite=Strict) and a page that moves on to the URL without the
// token, so it doesn't linger in history. WebSocket upgrades on /ws and non-GET
// /api requests also check `Origin`: cookies are shared by every port on
// 127.0.0.1, so a page of another local app would carry the token. A request
// without an Origin (not a browser, e.g. the CLI) still needs the token.
//
// A WebSocket on /ws?project=&path= joins that notebook's session. It is
// accepted before the notebook is opened: creating a .venv can take longer
// than an HTTP request may, and a browser can't read why an upgrade failed.
// With &fresh=1 it gets a session of its own instead, which ends with the socket.
//
// Any other GET or HEAD is a file of the built web app, `/` its index.html. The page
// reads its notebook from `?project=&path=`, as the link that `nb` opens has them.
// `fetch` serves them, never Bun's HTML routes, which skip the token check.
import { timingSafeEqual } from "node:crypto";
import { isAbsolute, resolve, sep } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { FILE_LIMIT, PROTOCOL_VERSION, type ProjectListing, type ServerHealth } from "@nb/protocol";
import { BlobStore, blobDir, isBlobHash } from "./blobs/store.ts";
import { changePyproject, listDependencies, readPyprojectText, withDependency, withoutDependency } from "./dependencies.ts";
import { listFiles } from "./files.ts";
import { parseOp } from "./session/ops.ts";
import { SessionRegistry } from "./session/registry.ts";
import type { Session, SessionClient } from "./session/session.ts";

export type ServerOptions = {
  port: number;
  token: string;
  /** Extra origins allowed to open the WebSocket and change things through /api, e.g. the Vite dev server. */
  allowedOrigins?: readonly string[];
  /** The open notebooks. Whoever stops the server closes them. */
  sessions?: SessionRegistry;
  /** The built web app's folder. */
  web?: string;
};

/** `vite build`'s output. The compiled CLI has it where `--asset packages/web/dist` puts it. */
const WEB_DIR = resolve(import.meta.dir, Bun.isStandaloneExecutable ? "dist" : "../../web/dist");

interface Joined {
  readonly session: Session;
  readonly client: SessionClient;
  readonly leave: () => void;
}

interface SocketData {
  readonly project: string;
  readonly path: string;
  readonly headless: boolean;
  readonly onlyReads: boolean;
  readonly fresh: boolean;
  /** Set when the socket opens; null when the notebook couldn't be opened, or needn't be. */
  joined?: Promise<Joined | null>;
}

const COOKIE = "nb_token";
const BLOBS = "/api/blobs/";

export function createServer({ port, token, allowedOrigins = [], sessions = new SessionRegistry(), web = WEB_DIR }: ServerOptions): Server<SocketData> {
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

  const server: Server<SocketData> = Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (req.method === "GET" && !url.pathname.startsWith("/api/") && url.pathname !== "/ws" && url.searchParams.has("token")) {
        return firstPageLoad(url, matches(url.searchParams.get("token")));
      }
      if (!authorized(req)) return new Response("missing or wrong token", { status: 401 });
      if (url.pathname === "/ws" || (req.method !== "GET" && url.pathname.startsWith("/api/"))) {
        const origin = req.headers.get("origin");
        if (origin !== null && !ownOrigins(srv.port).concat(allowedOrigins).includes(origin)) {
          return new Response(`Requests from ${origin} are not allowed. Use nb from its own page or the CLI.`, { status: 403 });
        }
      }
      if (url.pathname === "/ws") {
        const data = {
          project: url.searchParams.get("project") ?? "",
          path: url.searchParams.get("path") ?? "",
          headless: url.searchParams.get("headless") === "1",
          onlyReads: url.searchParams.get("readonly") === "1",
          fresh: url.searchParams.get("fresh") === "1",
        };
        if (srv.upgrade(req, { data })) return undefined;
        return new Response("expected a WebSocket upgrade", { status: 400 });
      }
      if (req.method === "GET" && url.pathname === "/api/health") {
        return Response.json({ ok: true, pid: process.pid, version: PROTOCOL_VERSION } satisfies ServerHealth);
      }
      if (req.method === "GET" && url.pathname === "/api/projects") return Response.json(sessions.projects());
      if (req.method === "GET" && url.pathname.startsWith(BLOBS)) {
        return blob(url.pathname.slice(BLOBS.length), url.searchParams.get("project") ?? "");
      }
      if (req.method === "GET" && url.pathname === "/api/listing") return listing(url.searchParams.get("project") ?? "");
      if (req.method === "POST" && url.pathname === "/api/packages") {
        srv.timeout(req, 0); // else Bun drops a request without an answer after 10 s
        return addPackages(sessions, url.searchParams, req.signal);
      }
      if ((req.method === "POST" || req.method === "DELETE") && url.pathname === "/api/dependencies") {
        srv.timeout(req, 0);
        return changeDependency(sessions, req.method, url.searchParams);
      }
      if (req.method === "POST" && url.pathname === "/api/env") {
        srv.timeout(req, 0);
        return prepareEnv(sessions, url.searchParams.get("project") ?? "");
      }
      if (req.method === "POST" && url.pathname === "/api/gc") {
        srv.timeout(req, 0);
        return collectGarbage(sessions, url.searchParams.get("project") ?? "");
      }
      if ((req.method === "GET" || req.method === "HEAD") && !url.pathname.startsWith("/api/")) return webFile(web, url.pathname);
      return new Response("not found", { status: 404 });
    },
    websocket: {
      // No limit: past one, Bun drops messages silently, and a replay can be any size.
      backpressureLimit: 0,
      open(ws) {
        ws.data.joined = join(ws, sessions);
      },
      // Messages sent while the notebook opens wait here, and go on in order.
      async message(ws, message) {
        const joined = await ws.data.joined;
        if (!joined) return;
        const op = parseOp(message.toString());
        if (op === null) ws.close(1008, "That message is not an nb operation. Update the client, then reconnect.");
        else joined.session.apply(joined.client, op);
      },
      async close(ws) {
        (await ws.data.joined)?.leave();
      },
    },
  });
  return server;
}

/** Connect a socket to its notebook's session, or say why it can't be opened and close it. */
async function join(ws: ServerWebSocket<SocketData>, sessions: SessionRegistry): Promise<Joined | null> {
  const { headless, onlyReads } = ws.data;
  const client: SessionClient = { headless, term: headless && !onlyReads, send: (message) => void ws.send(JSON.stringify(message)) };
  try {
    const unopened = ws.data.onlyReads ? await sessions.unopened(ws.data.project, ws.data.path) : null;
    if (unopened !== null) {
      for (const message of unopened) client.send(message);
      ws.close();
      return null;
    }
    if (ws.data.fresh) {
      const { session, close } = await sessions.openFresh(ws.data.project, ws.data.path);
      session.join(client);
      return { session, client, leave: () => void close() };
    }
    const session = await sessions.open(ws.data.project, ws.data.path);
    return { session, client, leave: session.join(client) };
  } catch (err) {
    client.send({ type: "openFailed", message: (err as Error).message });
    ws.close();
    return null;
  }
}

/** GET /api/blobs/<sha256>?project=<absolute folder>: the bytes of one blob. */
async function blob(hash: string, project: string): Promise<Response> {
  if (!isAbsolute(project)) return new Response("Add ?project= with the absolute path of the project folder.", { status: 400 });
  const store = new BlobStore(blobDir(project));
  if (!isBlobHash(hash) || !(await store.has(hash))) return new Response("no such blob", { status: 404 });
  // Never the output's own type: an HTML blob opened directly would run as a page of the app.
  return new Response(Bun.file(store.path(hash)), { headers: { "content-type": "application/octet-stream", "x-content-type-options": "nosniff" } });
}

/** GET /api/listing?project=<absolute folder>: the project's files and dependencies, as a `ProjectListing`. */
async function listing(project: string): Promise<Response> {
  if (!isAbsolute(project)) return new Response("Add ?project= with the absolute path of the project folder.", { status: 400 });
  try {
    const { files, more } = await listFiles(project, FILE_LIMIT);
    return Response.json({ files, more, dependencies: await listDependencies(project) } satisfies ProjectListing);
  } catch (err) {
    return new Response((err as Error).message, { status: 500 });
  }
}

/**
 * POST /api/packages?project=<absolute folder>&cwd=<absolute folder>&package=<name>...: install into the project's
 * environment. Relative paths in packages start from `cwd`, the client's folder. `cancel` aborts when the client leaves.
 */
async function addPackages(sessions: SessionRegistry, query: URLSearchParams, cancel: AbortSignal): Promise<Response> {
  const project = query.get("project") ?? "";
  const cwd = query.get("cwd") ?? "";
  const packages = query.getAll("package");
  if (!isAbsolute(project) || !isAbsolute(cwd) || packages.length === 0) {
    return new Response("Add ?project= with the absolute path of the project folder, &cwd= with that of your current folder, and &package= for each package.", { status: 400 });
  }
  try {
    return new Response(await sessions.install(project, packages, cwd, cancel));
  } catch (err) {
    return new Response((err as Error).message, { status: 500 });
  }
}

/**
 * POST /api/dependencies?project=<absolute folder>&package=<requirement>: install it as `nb add` does, then list it in
 * the project's pyproject.toml. Goes on if the client leaves, so no package stays installed and unlisted.
 * DELETE takes the entry, as written, off the list, and installs or uninstalls nothing.
 */
async function changeDependency(sessions: SessionRegistry, method: "POST" | "DELETE", query: URLSearchParams): Promise<Response> {
  const project = query.get("project") ?? "";
  const [requirement, ...more] = query.getAll("package");
  if (!isAbsolute(project) || requirement === undefined || more.length > 0) {
    return new Response("Add ?project= with the absolute path of the project folder and &package= with one package.", { status: 400 });
  }
  try {
    if (method === "DELETE") {
      changePyproject(project, (text, path) => withoutDependency(text, requirement, path));
    } else {
      const { text, path } = readPyprojectText(project);
      withDependency(text, requirement, path); // throws, before anything is installed, if it couldn't be listed
      await sessions.install(project, [requirement], project, new AbortController().signal);
      changePyproject(project, (text, path) => withDependency(text, requirement, path));
    }
    return new Response();
  } catch (err) {
    return new Response((err as Error).message, { status: 500 });
  }
}

/** POST /api/env?project=<absolute folder>: create the project's .venv if it has none. Goes on if the client leaves. */
async function prepareEnv(sessions: SessionRegistry, project: string): Promise<Response> {
  if (!isAbsolute(project)) return new Response("Add ?project= with the absolute path of the project folder.", { status: 400 });
  try {
    await sessions.prepare(project);
    return new Response();
  } catch (err) {
    return new Response((err as Error).message, { status: 500 });
  }
}

/** POST /api/gc?project=<absolute folder>: delete what the project no longer needs. */
async function collectGarbage(sessions: SessionRegistry, project: string): Promise<Response> {
  if (!isAbsolute(project)) return new Response("Add ?project= with the absolute path of the project folder.", { status: 400 });
  try {
    return new Response(await sessions.collectGarbage(project));
  } catch (err) {
    return new Response((err as Error).message, { status: 500 });
  }
}

/** A file of the built web app. index.html is asked for again on each load, so a new nb's page replaces the old one. */
async function webFile(web: string, pathname: string): Promise<Response> {
  const path = resolve(web, pathname === "/" ? "index.html" : pathname.slice(1));
  const file = Bun.file(path);
  // The URL has no `..` left, but `//etc/passwd` reaches `resolve` as an absolute path.
  if (path.startsWith(web + sep) && (await file.exists())) {
    const headers: Record<string, string> = { "content-type": file.type }; // else Bun leaves it out of a HEAD answer
    if (pathname === "/") headers["cache-control"] = "no-cache";
    return new Response(file, { headers });
  }
  if (pathname === "/") return new Response('The web app has not been built. Run "bun run build:web", then try again.', { status: 404 });
  return new Response("not found", { status: 404 });
}

/** Answer a page load that carries ?token=: set the cookie and drop the token from the URL. */
function firstPageLoad(url: URL, valid: boolean): Response {
  if (!valid) return new Response("missing or wrong token", { status: 401 });
  const clean = new URL(url);
  clean.searchParams.delete("token");
  // Not a 303, whose next request goes without the cookie when another site, such as the file nb opens, started the load.
  // A browser reads `//host/` as another server, and `new URL` has already made `/\host/` into it.
  const href = (clean.pathname.replace(/^\/+/, "/") + clean.search).replaceAll("&", "&amp;");
  return new Response(`<!doctype html><meta http-equiv="refresh" content="0;url=${href}"><a href="${href}">Open nb</a>\n`, {
    headers: {
      "content-type": "text/html;charset=utf-8",
      "cache-control": "no-store",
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
