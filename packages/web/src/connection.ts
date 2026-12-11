// The page's one WebSocket to the nb server, on the page's own origin: the token
// rides in the cookie that the first page load set. Every message the server
// sends goes to the store, in order. A closed socket is never reopened; `closed`
// says why the page stopped and what to do.
import type { ClientOp, ServerBroadcast } from "@nb/protocol";
import { applyBroadcast, type Store } from "./store.ts";

const NO_SERVER = "Could not connect to the nb server. Start it if it isn't running, then open the link it prints, which carries the token this page needs.";
const LOST = "Lost the connection to the nb server. Reload the page to reconnect. If the server restarted, open the new link it prints.";

/** Open the socket for the notebook named in `page`'s `project` and `path`. */
export function connect(store: Store, page: URL): WebSocket {
  const query = new URLSearchParams({ project: page.searchParams.get("project") ?? "", path: page.searchParams.get("path") ?? "" });
  const url = new URL(`/ws?${query}`, page);
  url.protocol = "ws:"; // the server listens on 127.0.0.1 only, without TLS
  const ws = new WebSocket(url);
  ws.addEventListener("message", (event) => applyBroadcast(store, JSON.parse(String(event.data)) as ServerBroadcast));
  ws.addEventListener("close", () => {
    store.closed.value ??= store.path.value === null ? NO_SERVER : LOST; // openFailed already said why
  });
  return ws;
}

/** Send an operation. The server's refusal of an earlier one is old news then. */
export function send(store: Store, ws: WebSocket, op: ClientOp): void {
  store.rejected.value = null;
  ws.send(JSON.stringify(op));
}
