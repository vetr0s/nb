// The notebook as the server last described it, in signals the views render
// from. `applyBroadcast` applies one server message; nothing else writes here
// except the connection, which sets `closed` and clears `rejected`, `history`,
// `fileHistory` and `notice`, commands.ts, which sets `inserting`, the cells, which
// clear `focus`, and a table's tools, which set `notice`. Values are
// the objects the server sent, so a view can tell by identity what changed. Printed
// text is the exception: it goes to a scrollback, in a new object for each piece.
//
// Run messages for a cell that is markdown or unknown here are ignored, and so
// are `output` and `runFinished` for a seq this client never saw start: a cell
// turned into markdown during its run still gets them, without a `runStarted`
// for a client that joined meanwhile.
import { batch, signal, type Signal } from "@preact/signals";
import {
  Scrollback,
  type CellId,
  type CellView,
  type CompleteBroadcast,
  type FileHistoryBroadcast,
  type HistoryBroadcast,
  type InsertOp,
  type InspectBroadcast,
  type InstallBroadcast,
  type KernelBroadcast,
  type Output,
  type PinState,
  type PythonEnv,
  type RejectedBroadcast,
  type RunFinishedBroadcast,
  type ScratchEntry,
  type ServerBroadcast,
  type VarInfo,
} from "@nb/protocol";

/** How many lines of printed text the page shows. */
export const LINES = 1000;

/** Neighbouring pieces of printed text, as a terminal shows them. Its scrollback grows while the run prints. */
export interface Printed {
  readonly kind: "printed";
  readonly scrollback: Scrollback;
}

/** An output as the page keeps it. */
export type RunOutput = Exclude<Output, { readonly kind: "stream" }> | Printed;

/**
 * Adds an output. Printed text goes to the scrollback of the printed text before it, as processing all that a long
 * run printed again for each new piece would freeze the page. That one is replaced, so a view can tell it changed.
 */
export function append(outputs: RunOutput[], output: Output): void {
  if (output.kind !== "stream") return void outputs.push(output);
  const last = outputs.at(-1);
  const scrollback = last?.kind === "printed" ? last.scrollback : new Scrollback(LINES);
  scrollback.write(output.text);
  if (last?.kind === "printed") outputs.pop();
  outputs.push({ kind: "printed", scrollback });
}

/** A cell's latest run. */
export interface Run {
  readonly seq: number;
  /** The code it runs. */
  readonly source: string;
  readonly outputs: readonly RunOutput[];
  /** Absent while it runs. */
  readonly finished?: RunFinishedBroadcast;
}

export interface Store {
  /** Null until the first snapshot. */
  readonly path: Signal<string | null>;
  readonly cells: Signal<readonly CellView[]>;
  readonly runs: Signal<ReadonlyMap<CellId, Run>>;
  readonly vars: Signal<ReadonlyMap<CellId, readonly VarInfo[]>>;
  /** Cells that aren't fresh. */
  readonly freshness: Signal<ReadonlyMap<CellId, "stale" | "order">>;
  /** See `PinsBroadcast` for the pins that it lacks. */
  readonly pins: Signal<ReadonlyMap<CellId, PinState>>;
  /** Its `message` lacks what a finished run's `unrecorded` says too, unless it is about the run in progress. */
  readonly kernel: Signal<KernelBroadcast | null>;
  readonly conflicts: Signal<ReadonlyMap<CellId, string>>;
  readonly saveError: Signal<string | null>;
  /** The latest message of each package's install. */
  readonly installs: Signal<ReadonlyMap<string, InstallBroadcast>>;
  /** Oldest first. */
  readonly scratch: Signal<readonly ScratchEntry[]>;
  /** How many `nb run` and `nb attach` are connected. */
  readonly terms: Signal<number>;
  /** The latest op the server refused from this client, until it sends another. */
  readonly rejected: Signal<RejectedBroadcast | null>;
  /** What the page's latest copy or save of a table left out, until it sends an op, or copies or saves again. */
  readonly notice: Signal<string | null>;
  /** The answer to the latest `history` op, until another is sent. */
  readonly history: Signal<HistoryBroadcast | null>;
  /** The answer to the latest `fileHistory` op, until another is sent. */
  readonly fileHistory: Signal<FileHistoryBroadcast | null>;
  /** The latest answer to a `complete` op. Its `reqId` says which editor's request it answers. */
  readonly completion: Signal<CompleteBroadcast | null>;
  /** The latest answer to an `inspect` op, by `reqId` too. */
  readonly help: Signal<InspectBroadcast | null>;
  /** Why the page has no notebook, or none any more. */
  readonly closed: Signal<string | null>;
  /** That of the last snapshot. Edits send it. */
  readonly version: Signal<number>;
  /** Null until the first snapshot, or if the server can't tell. */
  readonly env: Signal<PythonEnv | null>;
  /** An insert that a cell command sent, until its cell arrives or the server refuses an insert. */
  readonly inserting: Signal<InsertOp | null>;
  /** The cell that `inserting` made, which takes focus as it is drawn. */
  readonly focus: Signal<CellId | null>;
}

export function createStore(): Store {
  return {
    path: signal(null),
    cells: signal([]),
    runs: signal(new Map()),
    vars: signal(new Map()),
    freshness: signal(new Map()),
    pins: signal(new Map()),
    kernel: signal(null),
    conflicts: signal(new Map()),
    saveError: signal(null),
    installs: signal(new Map()),
    scratch: signal([]),
    terms: signal(0),
    rejected: signal(null),
    notice: signal(null),
    history: signal(null),
    fileHistory: signal(null),
    completion: signal(null),
    help: signal(null),
    closed: signal(null),
    version: signal(0),
    env: signal(null),
    inserting: signal(null),
    focus: signal(null),
  };
}

export function applyBroadcast(store: Store, message: ServerBroadcast): void {
  switch (message.type) {
    case "snapshot": {
      const ids = new Set(message.cells.map((cell) => cell.id));
      const code = new Set(message.cells.flatMap((cell) => (cell.kind === "code" ? [cell.id] : [])));
      batch(() => {
        store.path.value = message.path;
        store.cells.value = message.cells;
        store.runs.value = only(store.runs.value, code);
        store.vars.value = only(store.vars.value, code);
        store.freshness.value = only(store.freshness.value, ids);
        store.conflicts.value = only(store.conflicts.value, ids);
        store.version.value = message.version;
        store.env.value = message.env ?? null;
      });
      return;
    }
    case "cellEdited":
      store.cells.value = store.cells.value.map((cell) => (cell.id === message.cellId ? { ...cell, source: message.source } : cell));
      return;
    case "cellAttrs":
      store.cells.value = store.cells.value.map((cell) => (cell.id === message.cellId ? { ...cell, attrs: message.attrs } : cell));
      return;
    case "cellInserted": {
      const { after, cell } = message;
      const wanted = store.inserting.value;
      batch(() => {
        store.cells.value = placed(store.cells.value, cell, after);
        if (wanted?.after !== after || wanted.kind !== cell.kind || wanted.source !== cell.source) return;
        store.inserting.value = null;
        store.focus.value = cell.id;
      });
      return;
    }
    case "cellMoved": {
      const cell = store.cells.value.find((c) => c.id === message.cellId);
      if (cell === undefined) return;
      store.cells.value = placed(store.cells.value.filter((c) => c !== cell), cell, message.after);
      return;
    }
    case "cellDeleted": {
      const ids = new Set(store.cells.value.flatMap((cell) => (cell.id === message.cellId ? [] : [cell.id])));
      batch(() => {
        store.cells.value = store.cells.value.filter((cell) => ids.has(cell.id));
        store.runs.value = only(store.runs.value, ids);
        store.vars.value = only(store.vars.value, ids);
        store.freshness.value = only(store.freshness.value, ids);
        store.conflicts.value = only(store.conflicts.value, ids);
      });
      return;
    }
    case "runStarted":
      if (!store.cells.value.some((cell) => cell.id === message.cellId && cell.kind === "code")) return;
      store.runs.value = new Map(store.runs.value).set(message.cellId, { seq: message.seq, source: message.source, outputs: [] });
      return;
    case "output": {
      const run = store.runs.value.get(message.cellId);
      if (run?.seq !== message.seq) return;
      const outputs = [...run.outputs];
      append(outputs, message.output);
      const offered = message.output.kind === "error" ? message.output.install?.package : undefined;
      batch(() => {
        store.runs.value = new Map(store.runs.value).set(message.cellId, { ...run, outputs });
        // The installed package lacks the module, or the kernel needs a restart, so the offer shows again.
        // A failed install's message says more than the offer.
        if (offered === undefined || store.installs.value.get(offered)?.state !== "installed") return;
        const installs = new Map(store.installs.value);
        installs.delete(offered);
        store.installs.value = installs;
      });
      return;
    }
    case "runFinished": {
      const run = store.runs.value.get(message.cellId);
      if (run?.seq !== message.seq) return;
      batch(() => {
        store.runs.value = new Map(store.runs.value).set(message.cellId, { ...run, finished: message });
        if (store.kernel.value !== null) store.kernel.value = withoutNotice(store.kernel.value, store.runs.value);
      });
      return;
    }
    case "vars":
      if (!store.runs.value.has(message.cellId)) return;
      store.vars.value = new Map(store.vars.value).set(message.cellId, message.vars);
      return;
    case "freshness": {
      const next = new Map(store.freshness.value);
      for (const { cellId, state } of message.cells) {
        if (state === "fresh") next.delete(cellId);
        else next.set(cellId, state);
      }
      store.freshness.value = next;
      return;
    }
    case "pins":
      store.pins.value = new Map(message.cells.map(({ cellId, state }) => [cellId, state]));
      return;
    case "kernel":
      batch(() => {
        store.kernel.value = withoutNotice(message, store.runs.value);
        // Any other state means the process that held them is gone.
        if (message.state !== "idle" && message.state !== "busy") store.vars.value = new Map();
      });
      return;
    case "conflict":
      store.conflicts.value = new Map(store.conflicts.value).set(message.cellId, message.message);
      return;
    case "save":
      store.saveError.value = message.error;
      return;
    case "install":
      store.installs.value = new Map(store.installs.value).set(message.package, message);
      return;
    case "scratch":
      store.scratch.value = [...store.scratch.value, ...message.entries];
      return;
    case "scratchRemoved":
      store.scratch.value = store.scratch.value.filter((entry) => entry.id !== message.entryId);
      return;
    case "terms":
      store.terms.value = message.count;
      return;
    case "openFailed":
      store.closed.value = message.message;
      return;
    case "rejected":
      batch(() => {
        store.rejected.value = message;
        if (message.op.type === "insert") store.inserting.value = null;
      });
      return;
    case "history":
      store.history.value = message;
      return;
    case "fileHistory":
      store.fileHistory.value = message;
      return;
    case "complete":
      store.completion.value = message;
      return;
    case "inspect":
      store.help.value = message;
      return;
    case "joined": // the page shows each message as it comes, so it needs no end to the replay
    case "globals": // the answer to an op that only the CLI sends
      return;
    default:
      message satisfies never; // a new broadcast without a case fails the typecheck
  }
}

/**
 * `kernel` without the end of its message that a run's `unrecorded` repeats, which goes with that run:
 * the server sends no new message when the run's cell is deleted. While busy, the message is about the
 * run in progress, even if an earlier run has the same text.
 */
function withoutNotice(kernel: KernelBroadcast, runs: ReadonlyMap<CellId, Run>): KernelBroadcast {
  if (kernel.state === "busy") return kernel;
  const { message, ...rest } = kernel;
  const notice = [...runs.values()].flatMap((run) => run.finished?.unrecorded ?? []).find((text) => message?.endsWith(text));
  if (message === undefined || notice === undefined) return kernel;
  const left = message.slice(0, -notice.length).trimEnd();
  return left === "" ? rest : { ...rest, message: left };
}

/** `map` without the entries whose key `keep` lacks. */
function only<V>(map: ReadonlyMap<CellId, V>, keep: ReadonlySet<CellId>): ReadonlyMap<CellId, V> {
  return new Map([...map].filter(([id]) => keep.has(id)));
}

/** `cells` with `cell` placed after the cell `after`, or first for null. */
function placed(cells: readonly CellView[], cell: CellView, after: CellId | null): CellView[] {
  const index = after === null ? 0 : cells.findIndex((c) => c.id === after) + 1;
  return [...cells.slice(0, index), cell, ...cells.slice(index)];
}
