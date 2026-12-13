// The server serves the built web app, behind the token like every other request.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/server.ts";

const root = mkdtempSync(join(tmpdir(), "nb-page-"));
const web = join(root, "dist");
mkdirSync(join(web, "assets"), { recursive: true });
writeFileSync(join(web, "index.html"), "<!doctype html><div id=app></div>");
writeFileSync(join(web, "assets", "index-Cc_jEj98.js"), "app()");
writeFileSync(join(root, "secret.txt"), "private");
const server = createServer({ port: 0, token: "secret", web });
const unbuilt = createServer({ port: 0, token: "secret", web: join(root, "missing") });
afterAll(() => {
  server.stop(true);
  unbuilt.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function get(path: string, { from = server, cookie = "nb_token=secret", method = "GET" } = {}): Promise<Response> {
  return fetch(new URL(path, from.url), { method, headers: { cookie } });
}

/** The status line of a GET that no client tidied up, as fetch would with `..`. */
async function rawStatus(path: string): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>();
  let got = "";
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port: server.port ?? 0,
    socket: {
      data: (_, chunk) => void (got += chunk.toString()),
      close: () => resolve(got.split("\r\n")[0] ?? ""),
    },
  });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: nb_token=secret\r\nConnection: close\r\n\r\n`);
  return promise;
}

test("the page and its assets need the token", async () => {
  expect((await get("/?project=/p&path=a.nb.py", { cookie: "" })).status).toBe(401);
  expect((await get("/assets/index-Cc_jEj98.js", { cookie: "nb_token=nope" })).status).toBe(401);
  expect((await get("/", { cookie: "", method: "HEAD" })).status).toBe(401);
});

test("a HEAD request gets the headers that a GET of the page or an asset gets, and no body", async () => {
  for (const path of ["/?project=/p&path=a.nb.py", "/assets/index-Cc_jEj98.js"]) {
    const [head, full] = [await get(path, { method: "HEAD" }), await get(path)];
    expect({ status: head.status, type: head.headers.get("content-type"), cache: head.headers.get("cache-control") }).toEqual({
      status: 200,
      type: full.headers.get("content-type"),
      cache: full.headers.get("cache-control"),
    });
    expect(head.headers.get("content-length")).toBe(String((await full.arrayBuffer()).byteLength));
    expect(await head.text()).toBe("");
  }
});

test("the page is the built index.html for any notebook, and a browser asks for a newer one on each load", async () => {
  const res = await get("/?project=/p&path=a.nb.py");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toStartWith("text/html");
  expect(res.headers.get("cache-control")).toBe("no-cache");
  expect(await res.text()).toBe("<!doctype html><div id=app></div>");
});

test("an asset is served with its type", async () => {
  const res = await get("/assets/index-Cc_jEj98.js");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toStartWith("text/javascript");
  expect(await res.text()).toBe("app()");
});

test("a missing file, a folder or a path out of the built app is not found", async () => {
  for (const path of ["/assets/index-missing.js", "/assets", "/assets/..%2f..%2fsecret.txt"]) expect((await get(path)).status).toBe(404);
  for (const path of ["/../secret.txt", "/assets/../../secret.txt", `/${root}/secret.txt`]) expect(await rawStatus(path)).toBe("HTTP/1.1 404 Not Found");
});

test("without a build, the page says how to make one", async () => {
  const res = await get("/", { from: unbuilt });
  expect(res.status).toBe(404);
  expect(await res.text()).toBe('The web app has not been built. Run "bun run build:web", then try again.');
});
