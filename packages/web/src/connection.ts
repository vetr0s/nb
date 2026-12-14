// The page's one WebSocket to the nb server, on the page's own origin: the token
// rides in the cookie that the first page load set. Every message the server
// sends goes to the store, in order. A closed socket is never reopened; `closed`
// says why the page stopped and what to do. Output data too long for a message,
// and the project's listing, are fetched from the same server, and package changes go to it.
import type { ClientOp, OutputData, ProjectListing, ServerBroadcast } from "@nb/protocol";
import { applyBroadcast, type Store } from "./store.ts";

const NO_SERVER = "Could not connect to the nb server. Start it if it isn't running, then open the link it prints, which carries the token this page needs.";
const LOST = "Lost the connection to the nb server. Reload the page to reconnect. If the server restarted, open the new link it prints.";

/** Open the socket for the notebook named in `page`'s `project` and `path`. `heard` gets each message after the store. */
export function connect(store: Store, page: URL, heard: (message: ServerBroadcast) => void = () => {}): WebSocket {
  const query = new URLSearchParams({ project: page.searchParams.get("project") ?? "", path: page.searchParams.get("path") ?? "" });
  const url = new URL(`/ws?${query}`, page);
  url.protocol = "ws:"; // the server listens on 127.0.0.1 only, without TLS
  const ws = new WebSocket(url);
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as ServerBroadcast;
    applyBroadcast(store, message);
    heard(message);
  });
  ws.addEventListener("close", () => {
    store.closed.value ??= store.path.value === null ? NO_SERVER : LOST; // openFailed already said why
  });
  return ws;
}

/** Send an operation. The server's refusal of an earlier one is old news then, and so is the last history for a new one. */
export function send(store: Store, ws: WebSocket, op: ClientOp): void {
  store.rejected.value = null;
  if (op.type === "history") store.history.value = null;
  if (op.type === "fileHistory") store.fileHistory.value = null;
  ws.send(JSON.stringify(op));
}

/** An output's data, as a blob of its type. The server itself never says the type of one that it stores. */
export async function readData(page: URL, data: OutputData): Promise<Blob> {
  if (data.text !== undefined) return new Blob([data.text], { type: data.mime });
  const query = new URLSearchParams({ project: page.searchParams.get("project") ?? "" });
  try {
    const res = await fetch(new URL(`/api/blobs/${data.blob}?${query}`, page));
    if (!res.ok) throw new Error(await res.text());
    const blob = await res.blob();
    return blob.slice(0, blob.size, data.mime);
  } catch (err) {
    throw new Error(`An output could not be read (${(err as Error).message}). Run the cell again.`);
  }
}

/** The files and dependencies of `page`'s project. Throws the server's reason, or `LOST` if it didn't answer. */
export async function readProject(page: URL): Promise<ProjectListing> {
  const query = new URLSearchParams({ project: page.searchParams.get("project") ?? "" });
  const res = await fetch(new URL(`/api/listing?${query}`, page)).catch(() => {
    throw new Error(LOST);
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json() as Promise<ProjectListing>;
}

/** Install and list a package in `page`'s project, or unlist one. Throws the server's reason, or `LOST` if it didn't answer. */
export async function changePackage(page: URL, change: "add" | "remove", requirement: string): Promise<void> {
  const query = new URLSearchParams({ project: page.searchParams.get("project") ?? "", package: requirement });
  const res = await fetch(new URL(`/api/dependencies?${query}`, page), { method: change === "add" ? "POST" : "DELETE" }).catch(() => {
    throw new Error(LOST);
  });
  if (!res.ok) throw new Error(await res.text());
}
