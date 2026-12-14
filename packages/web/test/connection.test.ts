// `connect`, `send`, `readData`, `readProject` and `saveSetting` against a stand-in for the nb server: the socket the
// page opens, what it sends, what it says when the socket closes, the output data and listing it fetches, and the
// settings it saves.
import { afterEach, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { PROTOCOL_VERSION, type ClientOp, type ProjectListing, type ProjectSettings, type ServerBroadcast } from "@nb/protocol";
import { connect, readData, readProject, saveSetting, send as sendOp } from "../src/connection.ts";
import { createStore, type Store } from "../src/store.ts";

const NO_SERVER = "Could not connect to the nb server. Start it if it isn't running, then open the link it prints, which carries the token this page needs.";
const LOST = "Lost the connection to the nb server. Reload the page to reconnect. If the server restarted, open the new link it prints.";

const servers: Server<undefined>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
});

interface Fake {
  readonly page: URL;
  /** The path and query of each request, upgrades included. */
  readonly requests: string[];
  /** What the sockets sent. */
  readonly messages: string[];
}

/** A server that runs `open` on each socket, or refuses every upgrade as the nb server does without the token. */
function fakeServer(open: (ws: ServerWebSocket<undefined>) => void, refuse = false): Fake {
  const requests: string[] = [];
  const messages: string[] = [];
  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      requests.push(url.pathname + url.search);
      if (refuse) return new Response("missing or wrong token", { status: 401 });
      return srv.upgrade(req, { data: undefined }) ? undefined : new Response("expected a WebSocket upgrade", { status: 400 });
    },
    websocket: { open, message: (_ws, message) => void messages.push(String(message)) },
  });
  servers.push(server);
  return { page: new URL(`http://127.0.0.1:${server.port}/?project=/p&path=a.nb.py&headless=1&x=1`), requests, messages };
}

const send = (ws: ServerWebSocket<undefined>, message: ServerBroadcast): void => void ws.send(JSON.stringify(message));
const SNAPSHOT: ServerBroadcast = { type: "snapshot", protocol: PROTOCOL_VERSION, path: "a.nb.py", version: 0, cells: [{ id: "c1", kind: "code", source: "", attrs: [] }] };

/** Connect, and resolve once the socket has closed and the store took it in. */
function closed(store: Store, page: URL): Promise<WebSocket> {
  const ws = connect(store, page);
  return new Promise((resolve) => ws.addEventListener("close", () => resolve(ws)));
}

test("opens /ws with only the page's project and path", async () => {
  const { page, requests } = fakeServer((ws) => ws.close());
  const ws = await closed(createStore(), page);
  expect(ws.url).toBe(`ws://127.0.0.1:${page.port}/ws?project=%2Fp&path=a.nb.py`);
  expect(requests).toEqual(["/ws?project=%2Fp&path=a.nb.py"]);
});

test("applies each message in order", async () => {
  const kernel: ServerBroadcast = { type: "kernel", state: "idle" };
  const { page } = fakeServer((ws) => {
    send(ws, SNAPSHOT);
    send(ws, { type: "cellEdited", cellId: "c1", source: "x = 1\n" });
    send(ws, kernel);
  });
  const store = createStore();
  const heard: [string, string | null][] = [];
  connect(store, page, (message) => heard.push([message.type, store.path.value]));
  while (store.kernel.value === null) await Bun.sleep(5);
  expect(heard).toEqual([["snapshot", "a.nb.py"], ["cellEdited", "a.nb.py"], ["kernel", "a.nb.py"]]);
  expect(store.path.value).toBe("a.nb.py");
  expect(store.cells.value).toEqual([{ id: "c1", kind: "code", source: "x = 1\n", attrs: [] }]);
  expect(store.kernel.value).toEqual(kernel);
  expect(store.closed.value).toBeNull();
});

test("send sends an operation and forgets the last refusal and the page's notice", async () => {
  const op: ClientOp = { type: "edit", cellId: "c1", source: "x = 1\n", version: 0 };
  const { page, messages } = fakeServer((ws) => send(ws, { type: "rejected", op, message: "Cell c1 no longer exists." }));
  const store = createStore();
  const ws = connect(store, page);
  while (store.rejected.value === null) await Bun.sleep(5);
  store.notice.value = "Plot histogram of a did nothing.";
  sendOp(store, ws, op);
  expect(store.rejected.value).toBeNull();
  expect(store.notice.value).toBeNull();
  while (messages.length === 0) await Bun.sleep(5);
  expect(messages.map((message) => JSON.parse(message))).toEqual([op]);
});

test("sending a history op forgets the last answer", async () => {
  const answer: ServerBroadcast = { type: "history", cellId: "c1", versions: [] };
  const { page, messages } = fakeServer((ws) => send(ws, answer));
  const store = createStore();
  const ws = connect(store, page);
  while (store.history.value === null) await Bun.sleep(5);
  sendOp(store, ws, { type: "run", cellIds: ["c1"] });
  expect(store.history.value).toEqual(answer);
  sendOp(store, ws, { type: "history", cellId: "c1" });
  expect(store.history.value).toBeNull();
  while (messages.length < 2) await Bun.sleep(5);
  expect(messages.map((message) => JSON.parse(message))).toEqual([{ type: "run", cellIds: ["c1"] }, { type: "history", cellId: "c1" }]);
});

test("sending a fileHistory op forgets the last list of saved versions", async () => {
  const answer: ServerBroadcast = { type: "fileHistory", versions: [] };
  const { page, messages } = fakeServer((ws) => send(ws, answer));
  const store = createStore();
  const ws = connect(store, page);
  while (store.fileHistory.value === null) await Bun.sleep(5);
  sendOp(store, ws, { type: "history", cellId: "c1" });
  expect(store.fileHistory.value).toEqual(answer);
  sendOp(store, ws, { type: "fileHistory" });
  expect(store.fileHistory.value).toBeNull();
  while (messages.length < 2) await Bun.sleep(5);
  expect(messages.map((message) => JSON.parse(message))).toEqual([{ type: "history", cellId: "c1" }, { type: "fileHistory" }]);
});

test("a socket refused before any snapshot says to start the server and open its link", async () => {
  const { page } = fakeServer(() => {}, true);
  const store = createStore();
  await closed(store, page);
  expect(store.closed.value).toBe(NO_SERVER);
});

test("a socket closed after a snapshot says the connection was lost", async () => {
  const { page } = fakeServer((ws) => {
    send(ws, SNAPSHOT);
    ws.close();
  });
  const store = createStore();
  await closed(store, page);
  expect(store.path.value).toBe("a.nb.py");
  expect(store.closed.value).toBe(LOST);
});

test("openFailed's message stays after the server closes the socket", async () => {
  const message = "/p/a.nb.py could not be read (ENOENT). Check that the file exists and is readable UTF-8 text, then open it again.";
  const { page } = fakeServer((ws) => {
    send(ws, { type: "openFailed", message });
    ws.close();
  });
  const store = createStore();
  await closed(store, page);
  expect(store.closed.value).toBe(message);
});

test("readData gives an output's data its type, and says why it can't", async () => {
  const requests: string[] = [];
  const known = "a".repeat(64);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname, search } = new URL(req.url);
      requests.push(pathname + search);
      if (!pathname.endsWith(known)) return new Response("no such blob", { status: 404 });
      return new Response("<svg/>", { headers: { "content-type": "application/octet-stream" } });
    },
  });
  servers.push(server);
  const page = new URL(`http://127.0.0.1:${server.port}/?token=t&project=/my%20p&path=a.nb.py`);

  const inline = await readData(page, { mime: "image/svg+xml", text: "<svg>é</svg>" });
  expect([inline.type, await inline.text()]).toEqual(["image/svg+xml", "<svg>é</svg>"]);
  expect(requests).toEqual([]);
  const fetched = await readData(page, { mime: "image/svg+xml", blob: known });
  expect([fetched.type, await fetched.text()]).toEqual(["image/svg+xml", "<svg/>"]);
  expect(requests).toEqual([`/api/blobs/${known}?project=%2Fmy+p`]);

  const gone = { mime: "image/png", blob: "b".repeat(64) } as const;
  await expect(readData(page, gone)).rejects.toThrow("An output could not be read (no such blob). Run the cell again.");
  await server.stop(true);
  await expect(readData(page, gone)).rejects.toThrow(/^An output could not be read \(.+\)\. Run the cell again\.$/);
});

test("readProject lists the page's project, and says why it can't", async () => {
  const requests: string[] = [];
  const listing: ProjectListing = {
    files: ["a.nb.py", "data/x.csv"],
    more: false,
    dependencies: ["pandas"],
    settings: { "keep-versions": 3, "idle-timeout-minutes": null },
  };
  let fail = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname, search } = new URL(req.url);
      requests.push(pathname + search);
      return fail ? new Response("nope", { status: 500 }) : Response.json(listing);
    },
  });
  servers.push(server);
  const page = new URL(`http://127.0.0.1:${server.port}/?project=/my%20p&path=a.nb.py`);

  expect(await readProject(page)).toEqual(listing);
  expect(requests).toEqual(["/api/listing?project=%2Fmy+p"]);
  fail = true;
  await expect(readProject(page)).rejects.toThrow(/^nope$/);
  await server.stop(true);
  await expect(readProject(page)).rejects.toThrow(LOST);
});

test("saveSetting posts the key and value for the page's project, and says why it can't", async () => {
  const requests: string[] = [];
  const settings: ProjectSettings = { "keep-versions": 5, "idle-timeout-minutes": null };
  let fail = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname, search } = new URL(req.url);
      requests.push(`${req.method} ${pathname}${search}`);
      return fail ? new Response("nope", { status: 400 }) : Response.json(settings);
    },
  });
  servers.push(server);
  const page = new URL(`http://127.0.0.1:${server.port}/?project=/my%20p&path=a.nb.py`);

  expect(await saveSetting(page, "keep-versions", " 5")).toEqual(settings);
  expect(requests).toEqual(["POST /api/settings?project=%2Fmy+p&key=keep-versions&value=+5"]);
  fail = true;
  await expect(saveSetting(page, "keep-versions", "0")).rejects.toThrow(/^nope$/);
  await server.stop(true);
  await expect(saveSetting(page, "keep-versions", "5")).rejects.toThrow(LOST);
});
