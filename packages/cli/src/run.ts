// `nb run <file> [--cell N|name] [--json]`: run a notebook's code cells in its live kernel and
// print their text outputs. This is one more client of the notebook's session, so
// the runs are recorded, and open browser tabs show them. If a run could not be fully
// recorded, the file its cell is pinned to was not written, or a module it imported
// changed after the kernel imported it, a notice on stderr names the cell. The exit
// code and the cells after it don't change.
//
// With --json, stdout gets one line per cell as its run ends instead, with the cell's
// outputs in the protocol's form and each run of one stream's chunks joined. A PNG, and
// an SVG or CSV over 256 KiB, is the path of its blob, which an agent can read. A frame's
// shape, and the rows its CSV kept, follow its CSV, so a cut one shows, and HTML is left out.
//
// Cells are requested one at a time. A cell that fails then stops the run, and if
// this process is killed, the server runs no more than the cell it was asked for.
// A cell whose run hasn't started a second after it was asked for gets one notice on
// stderr, naming the cell that runs instead and `nb interrupt`, which stops it.
//
// Ctrl-c, SIGTERM and a closed terminal (SIGHUP) interrupt the cell and end the run.
// While another client's cell runs, they take back the cell asked for, and the other
// one goes on. A second signal only ends this process. An output that can't be printed
// ends the run in the same way: the reader of a pipe has quit, or the terminal is gone,
// and a cell left running would block the next run.
import { dlopen } from "bun:ffi";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { constants } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { CSV_KEPT, FRAME_SHAPE, PROTOCOL_VERSION, errorText, type BlobHash, type CellId, type CellView, type ClientOp, type Freshness, type KernelBroadcast, type Output, type RunOp, type RunStartedBroadcast, type RunStatus, type ScratchOp, type ServerBroadcast, type SnapshotBroadcast } from "@nb/protocol";
import { blobDir } from "@nb/server/blobs";
import { askServer, type ServerInfo } from "@nb/server/state";
import { startServer } from "./server.ts";

export const OTHER_VERSION = 'The server speaks another version of nb. Run "nb server stop", then try again.';

/** A notebook that takes longer to open is waiting for its project's packages. */
const SLOW_OPEN_MS = 1000;

/** A cell whose run hasn't started this long after it was asked for waits for another one. */
const WAIT_NOTICE_MS = 1000;

/** A parameter of `/ws`, see `@nb/protocol`. */
type OpenMode = "readonly" | "fresh";

interface LatestRun {
  readonly outputs: Output[];
  status?: RunStatus;
  freshness: Freshness;
}

/** A code cell, numbered from 1 among the code cells, as `--cell` counts them. */
export interface CodeCell {
  readonly id: CellId;
  readonly number: number;
  readonly name: string | null;
  readonly skip: boolean;
  readonly source: string;
}

/** What `--json` prints of a cell's run. */
interface CellRun {
  readonly number: number;
  readonly name: string | null;
  readonly status: RunStatus;
  readonly freshness: Freshness;
  readonly outputs: readonly JsonOutput[];
}

/** An output as `--json` prints it: data has a `path` where it has a blob, and an error's traceback is one text. */
type JsonOutput =
  | Extract<Output, { kind: "stream" }>
  | { readonly kind: "display" | "result"; readonly data: readonly ({ readonly mime: string; readonly text: string } | { readonly mime: string; readonly path: string })[] }
  | (Omit<Extract<Output, { kind: "error" }>, "traceback"> & { readonly traceback: string });

/** What `--json` keeps of a value besides its text/plain: images, and a frame's CSV, shape and rows kept. */
const KEPT_TYPES = new Set(["image/png", "image/svg+xml", "text/csv", FRAME_SHAPE, CSV_KEPT]);

/** The server refused to run code, or dropped it from the queue. */
export class Rejected extends Error {}

/** Which of stdout and stderr were last left without a newline. Both count, as they can share a terminal. */
const openLines = new Set<NodeJS.WriteStream>();

/** Run the notebook, or only its `cell`-th code cell. With `json`, print each cell's run as a line of JSON. Resolves to the exit code. */
export async function runCommand(file: string, cell: string | undefined, json: boolean): Promise<number> {
  const { session, snapshot, kernel } = await openNotebook(file);
  /** Say which run the cell asked for waits for, if another is known to be going. */
  const waits = (number: number): void => {
    const [running] = session.going.values();
    if (running === undefined || running.yours === true) return;
    const other = codeCells(snapshot.cells).find((c) => c.id === running.cellId);
    const what = other === undefined ? "another run" : `cell ${other.number}`;
    console.error(ownLine(`Cell ${number} waits for ${what} to finish. Run "nb interrupt ${file}" to stop it.`));
  };
  try {
    if (kernel.state === "dead") session.send({ type: "restart" }); // its variables are gone anyway
    const freshness = new Map<CellId, Freshness>(); // as the server last sent it. A cell it never named is fresh
    session.keep = (message) => {
      if (message.type === "freshness") for (const { cellId, state } of message.cells) freshness.set(cellId, state);
      return true;
    };
    const signals = endSignals();
    for (const { id, number, name } of chooseCells(snapshot.cells, cell)) {
      const outputs: Output[] = [];
      const show = json ? async (output: Output) => addOutput(outputs, output) : (output: Output) => print(output, session);
      const waiting = setTimeout(waits, WAIT_NOTICE_MS, number);
      const status = await runCode(session, { type: "run", cellIds: [id] }, `Cell ${number}: `, signals, show).finally(() => clearTimeout(waiting));
      if (json) {
        const run: CellRun = { number, name, status, freshness: freshness.get(id) ?? "fresh", outputs: await Promise.all(outputs.map((o) => jsonOutput(o, session))) };
        await write(process.stdout, `${JSON.stringify(run)}\n`);
      }
      if (status === "ok") continue;
      console.error(ownLine(`Cell ${number} ${status === "error" ? "failed. Fix it, then run it again" : "was interrupted"}. No cell after it was run.`));
      return 1;
    }
    return 0;
  } finally {
    session.close();
  }
}

/** Why the notebook the user named can't be read, and what to do. */
export function cantOpen(file: string, err: Error): Error {
  return new Error(`${file} could not be opened (${err.message}). Check the path, then try again.`);
}

/**
 * Join a notebook's session, which the server opens if it must. With `readonly` it doesn't, and sends the file's
 * cells instead. With `fresh` it starts a second session, for this client only. The caller closes the connection.
 */
export async function openNotebook(file: string, mode?: OpenMode): Promise<{ session: Connection; snapshot: SnapshotBroadcast; kernel: KernelBroadcast }> {
  const notebook = await realpath(resolve(file)).catch((err: Error) => {
    throw cantOpen(file, err);
  });
  const project = projectOf(dirname(notebook));
  const { info } = await startServer();
  const session = new Connection(info, project, relative(project, notebook), mode);
  const slow = setTimeout(() => console.error("nb: Opening the notebook. The first time, this installs the project's packages."), SLOW_OPEN_MS);
  try {
    const snapshot = await session.next();
    if (snapshot.type === "openFailed") throw new Error(snapshot.message);
    const kernel = await session.next();
    if (snapshot.type !== "snapshot" || snapshot.protocol !== PROTOCOL_VERSION || kernel.type !== "kernel") throw new Error(OTHER_VERSION);
    return { session, snapshot, kernel };
  } catch (err) {
    session.close();
    throw err;
  } finally {
    clearTimeout(slow);
  }
}

/** What a joining client is sent of each cell's latest run, and its freshness. One without a `status` hasn't finished. */
export async function latestRuns(session: Connection): Promise<Map<CellId, LatestRun>> {
  const runs = new Map<CellId, LatestRun>();
  for (let message = await session.next(); message.type !== "joined"; message = await session.next()) {
    if (message.type === "runStarted") runs.set(message.cellId, { outputs: [], freshness: "fresh" });
    if (message.type === "freshness") {
      for (const { cellId, state } of message.cells) {
        const run = runs.get(cellId);
        if (run !== undefined) run.freshness = state;
      }
    }
    const run = "cellId" in message ? runs.get(message.cellId) : undefined;
    if (run === undefined) continue;
    if (message.type === "output") run.outputs.push(message.output);
    if (message.type === "runFinished") run.status = message.status;
  }
  return runs;
}

/** The nearest project that a folder is or is in, else the folder itself. */
export function projectOf(folder: string): string {
  for (let dir = folder; ; dir = dirname(dir)) {
    // nb.db: a folder without a pyproject.toml that was opened as a project before.
    if (existsSync(join(dir, "pyproject.toml")) || existsSync(join(dir, ".nb", "nb.db"))) return dir;
    if (dir === dirname(dir)) return folder;
  }
}

/** The cells to run. `wanted` is a number, else a code cell's `name=`. */
export function chooseCells(cells: readonly CellView[], wanted: string | undefined): CodeCell[] {
  const code = codeCells(cells);
  if (wanted === undefined) return code.filter((c) => !c.skip);
  const numbered = code.filter((c) => String(c.number) === wanted);
  if (numbered.length > 0) return numbered;
  const named = code.filter((c) => c.name === wanted);
  if (named.length === 1) return named;
  if (named.length > 1) throw new Error(`Cells ${named.map((c) => c.number).join(", ")} are all named ${wanted}. Rename all but one, or give a number.`);
  const names = code.flatMap((c) => c.name ?? []);
  const listed = names.length === 0 ? "None has a name=." : `Their names are ${names.join(", ")}.`;
  throw new Error(`There is no cell ${wanted}. The notebook has ${code.length} code cell${code.length === 1 ? "" : "s"}. ${listed} Give a number from 1, not counting markdown cells, or a name.`);
}

export function codeCells(cells: readonly CellView[]): CodeCell[] {
  return cells.filter((c) => c.kind === "code").map(({ id, attrs, source }, i) => ({
    id,
    number: i + 1,
    name: attrs.find((a) => a.key === "name")?.value ?? null,
    skip: attrs.some((a) => a.key === "skip"),
    source,
  }));
}

/** The signals that end a run. */
export function endSignals(): NodeJS.Signals[] {
  return ignoresHangup() ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
}

/** Whether nb was started with SIGHUP ignored, as `nohup` does. A listener would undo that, and Bun can't tell. */
function ignoresHangup(): boolean {
  const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
    sigaction: { args: ["i32", "ptr", "ptr"], returns: "i32" },
  });
  const action = new BigUint64Array(32); // more than a `struct sigaction` needs; its handler comes first
  libc.symbols.sigaction(constants.signals.SIGHUP, null, action);
  return action[0] === 1n; // SIG_IGN
}

/**
 * Run one cell or one piece of scratch code, and `show` its outputs. `label` starts a notice about it.
 * The first of `signals` interrupts it, and the next ends this process.
 */
export async function runCode(session: Connection, op: RunOp | ScratchOp, label: string, signals: readonly NodeJS.Signals[], show: (output: Output) => Promise<void>): Promise<RunStatus> {
  let interrupted = false;
  const stopListening = (): void => signals.forEach((signal) => process.off(signal, interrupt));
  const interrupt = (): void => {
    interrupted = true;
    session.send({ type: "cancel" });
    stopListening(); // last, as from here on a signal ends this process
  };
  let seq: number | undefined;
  let printError: unknown;
  for (const signal of signals) process.on(signal, interrupt);
  session.send(op);
  try {
    for (;;) {
      const message = await session.next();
      if (message.type === "rejected") throw new Rejected(message.message);
      if (message.type === "runStarted" && message.yours) seq = message.seq;
      if (message.type === "output" && message.seq === seq && printError === undefined) {
        try {
          await show(message.output);
        } catch (err) {
          printError = err;
          if (!interrupted) interrupt(); // a second one could cut short the cell's own cleanup
        }
      }
      if (message.type === "runFinished" && message.seq === seq) {
        for (const notice of [message.unrecorded, message.pinError, message.oldImports]) {
          // A closed stderr is ignored here, as the exit code tells how the cell ended.
          if (notice !== undefined) await write(process.stderr, `${ownLine(`${label}${notice}`)}\n`).catch(() => {});
        }
        if (printError !== undefined) throw printError;
        // The cell can have ended just before the interrupt, or have caught it.
        return interrupted ? "interrupted" : message.status;
      }
    }
  } finally {
    stopListening();
  }
}

export async function print(output: Output, session: Connection): Promise<void> {
  if (output.kind === "stream") {
    await write(process[output.name], output.text);
  } else if (output.kind === "error") {
    const advice = output.install?.message ?? output.hint;
    await write(process.stderr, advice === undefined ? errorText(output) : `${errorText(output)}${advice}\n`);
  } else {
    const plain = output.data.find((d) => d.mime === "text/plain");
    if (plain !== undefined) await write(process.stdout, `${plain.text ?? (await session.blob(plain.blob)).toString()}\n`);
  }
}

/** Add an output, joined to the last one if both are of one stream. Unlike `joinStreams`, stdout and stderr stay apart. */
function addOutput(outputs: Output[], output: Output): void {
  const last = outputs.at(-1);
  if (output.kind === "stream" && last?.kind === "stream" && last.name === output.name) outputs[outputs.length - 1] = { ...last, text: last.text + output.text };
  else outputs.push(output);
}

async function jsonOutput(output: Output, session: Connection): Promise<JsonOutput> {
  if (output.kind === "stream") return output;
  if (output.kind === "error") return { ...output, traceback: errorText(output) };
  const data = [];
  for (const d of output.data) {
    if (d.mime === "text/plain") data.push({ mime: d.mime, text: d.text ?? (await session.blob(d.blob)).toString() });
    // Bytes, as a PNG's, always have a file. Text has one only past 256 KiB.
    else if (KEPT_TYPES.has(d.mime)) data.push(d.text === undefined ? { mime: d.mime, path: session.blobPath(d.blob) } : { mime: d.mime, text: d.text });
  }
  return { kind: output.kind, data };
}

// Waits until the text is written, as `process.exit` drops what isn't. Not with `Bun.write`: on a full
// pipe it repeats text, or blocks the event loop until the server drops this client for its silence.
export function write(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once("error", reject); // a closed pipe; without a listener, it would also crash the process
    stream.write(text, (err) => {
      if (err) return reject(err);
      stream.off("error", reject);
      if (text.endsWith("\n")) openLines.delete(stream);
      else openLines.add(stream);
      resolve();
    });
  });
}

/** A message of nb's own, to print on stderr at once. It starts with a newline if a cell left a line open. */
export function ownLine(message: string): string {
  const start = openLines.size > 0 ? "\n" : "";
  openLines.clear();
  return `${start}nb: ${message}`;
}

/** A WebSocket to a notebook's session, read one message at a time. */
class Connection {
  private readonly socket: WebSocket;
  private readonly messages: ReadableStreamDefaultReader<ServerBroadcast>;
  /** Sees each message as it arrives. One that it returns false for is dropped, so that it doesn't wait for `next`. */
  keep: (message: ServerBroadcast) => boolean = () => true;
  /** The runs started and not finished, by seq, as their messages arrive, the replay's included. */
  readonly going = new Map<number, RunStartedBroadcast>();

  constructor(private readonly info: ServerInfo, private readonly project: string, path: string, mode: OpenMode | undefined) {
    const url = `ws://127.0.0.1:${info.port}/ws?${new URLSearchParams({ project, path, headless: "1", ...(mode === undefined ? {} : { [mode]: "1" }) })}`;
    // The DOM's type has no headers. Bun's WebSocket does.
    this.socket = new WebSocket(url, { headers: { authorization: `Bearer ${info.token}` } } as unknown as string[]);
    const messages = new ReadableStream<ServerBroadcast>({
      start: (queue) => {
        this.socket.onmessage = (event) => {
          const message = JSON.parse(String(event.data)) as ServerBroadcast;
          if (message.type === "runStarted") this.going.set(message.seq, message);
          if (message.type === "runFinished") this.going.delete(message.seq);
          if (this.keep(message)) queue.enqueue(message);
        };
        this.socket.onclose = () => queue.close();
      },
    });
    this.messages = messages.getReader();
  }

  async next(): Promise<ServerBroadcast> {
    const { value } = await this.messages.read();
    if (value === undefined) throw new Error('The nb server stopped before the command ended. Run "nb server start", then try again.');
    return value;
  }

  send(op: ClientOp): void {
    this.socket.send(JSON.stringify(op));
  }

  /** Output data too long for a message. */
  async blob(hash: BlobHash): Promise<Buffer> {
    const res = await askServer(this.info, `/api/blobs/${hash}?${new URLSearchParams({ project: this.project })}`);
    const body = await buffer(res);
    if (res.statusCode !== 200) throw new Error(`An output could not be read (${body.toString()}). Run the cell again.`);
    return body;
  }

  /** The file that holds output data too long for a message. */
  blobPath(hash: BlobHash): string {
    return join(blobDir(this.project), hash);
  }

  close(): void {
    this.socket.close();
  }
}
