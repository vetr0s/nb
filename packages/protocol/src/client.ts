// Messages between the server and its clients (web app, CLI) over the
// session's WebSocket, tagged by `type`. Clients send operations; the server
// applies them (last edit wins), then broadcasts the result to every client,
// the sender included. Clients render broadcasts and never assume an op worked.
// A `history`, `fileHistory`, `globals`, `complete` or `inspect` op changes nothing, so only its sender gets the answer.
// A client connects to one notebook: `/ws?project=<absolute folder>&path=<notebook,
// relative to the project>`. A message that isn't an operation closes the connection.
// `&headless=1` is for a client that runs the cells itself, as `nb run` does: cells
// changed by an outside save are re-run only while a client without it is connected.
// `&readonly=1` is for a client that only reads, as `nb export` does. If the notebook isn't
// open, it gets the file's cells, a `stopped` kernel and `joined`, and the connection closes.
// Clients hear how many are connected with `&headless=1` and without `&readonly=1` (`terms`).
// `&fresh=1` is for `nb check`: the client gets a session of its own, of the file as it is now,
// with a new kernel. It records no runs and saves no edits, and it ends with the connection.
import type { DoneMessage, ErrorMessage, GlobalInfo, OutputData, RunStatus, VarInfo } from "./kernel.ts";

/**
 * nb's version. Raise it when a client message or an `/api` answer changes in a way that the other side of an
 * older nb would misread or wait for. A server that predates it sends none. 1: `joined`. 2: `&fresh=1`.
 * 3: `fileHistory` and `restore`. 4: `globals`. 5: `complete` and `inspect`.
 */
export const PROTOCOL_VERSION = 5;

/** Server-assigned id of a cell. Lives in memory only, never in the file. */
export type CellId = string;

export type CellKind = "code" | "md";

/** A marker attribute as clients see it; `value` is null for a bare flag. */
export interface CellAttr {
  readonly key: string;
  readonly value: string | null;
  /** How the file spells it, such as `pin='a.svg'`. */
  readonly raw: string;
}

export interface CellView {
  readonly id: CellId;
  readonly kind: CellKind;
  readonly source: string;
  readonly attrs: readonly CellAttr[];
  /** The marker's Jupytext title, as in `# %% Load data`, so a client can show the whole marker. */
  readonly title?: string;
}

/**
 * fresh: nothing to show. stale: source changed since the output. order: after its run, a cell above changed or
 * re-ran, or the kernel was lost to a restart, crash or idle stop. A lost kernel marks the first cell too.
 */
export type Freshness = "fresh" | "stale" | "order";

/** A package that should provide a module a cell failed to import. Nothing is installed until a person agrees. */
export interface InstallOffer {
  readonly package: string;
  /** What is missing and what to do, for people. */
  readonly message: string;
  /** The module reaches only a kernel that starts after the install, so the message says to restart it. */
  readonly restart?: true;
}

/** Code that was run without being in a cell. */
export interface ScratchEntry {
  /** Unlike any cell's. Messages about its run have it as their `cellId`. */
  readonly id: CellId;
  readonly source: string;
  /** When it was sent, in unix milliseconds. */
  readonly at: number;
}

/** One output of a run, in the order the kernel produced it. */
export type Output =
  | { readonly kind: "stream"; readonly name: "stdout" | "stderr"; readonly text: string }
  | { readonly kind: "display" | "result"; readonly data: readonly OutputData[] }
  | {
      readonly kind: "error";
      readonly ename: ErrorMessage["ename"];
      readonly evalue: ErrorMessage["evalue"];
      readonly traceback: ErrorMessage["traceback"];
      readonly install?: InstallOffer;
      /** Why cells can't import a module that is one of the user's own files, and what to do. Never with `install`. */
      readonly hint?: string;
    };

/** stopped: ended after the idle timeout; a run or restart starts a new one. dead: crashed or failed to start; needs a restart. */
export type KernelState = "starting" | "idle" | "busy" | "stopped" | "dead";

// ── client → server ──────────────────────────────────────────────────────────
// Positions are anchored to a cell id, not an index, so concurrent edits from
// another client don't shift them. `after: null` means the top of the notebook.

/**
 * Replace a cell's source; the last edit between clients wins. `version` is that of the last snapshot the
 * client applied. An edit older than the snapshot in which the file changed the cell's source leaves the
 * cell with the file's text: a new cell below it, without marker attributes, gets the edit, and its
 * `cellInserted` is followed by a `conflict`, as in a merge. Later such edits of the cell go to that cell.
 * An edit equal to the file's text is a plain one, and a change to the marker alone doesn't count.
 */
export interface EditOp {
  readonly type: "edit";
  readonly cellId: CellId;
  readonly source: string;
  readonly version: number;
}

export interface InsertOp {
  readonly type: "insert";
  readonly after: CellId | null;
  readonly kind: CellKind;
  readonly source: string;
}

export interface MoveOp {
  readonly type: "move";
  readonly cellId: CellId;
  readonly after: CellId | null;
}

export interface DeleteOp {
  readonly type: "delete";
  readonly cellId: CellId;
}

/**
 * Run these cells in the order given. One that doesn't end `ok` drops the rest of them.
 * The sender hears about each of them: a `runStarted` marked `yours`, or a `rejected` if the run was dropped first.
 * A queued re-run after an outside save of one of them, with the same code, becomes the sender's run of it. So does a
 * running one of the first cell. Its `runStarted` then comes again, followed by its outputs so far.
 */
export interface RunOp {
  readonly type: "run";
  readonly cellIds: readonly CellId[];
}

/** Stop the running cell (SIGINT). The kernel keeps its state; queued runs are dropped. */
export interface InterruptOp {
  readonly type: "interrupt";
}

/**
 * Drop the sender's queued runs, and stop the running cell if the sender asked for it.
 * Re-runs after an outside save are nobody's unless a `run` took them over, so they end too. Other clients' runs go on.
 */
export interface CancelOp {
  readonly type: "cancel";
}

/** Replace the kernel with a fresh process. In-memory state is lost; outputs stay. */
export interface RestartOp {
  readonly type: "restart";
}

/**
 * Install a package into the project's environment, e.g. the one in an `InstallOffer`. All clients
 * hear how it goes (`install`). Nothing new starts while that package is being installed.
 */
export interface InstallOp {
  readonly type: "install";
  readonly package: string;
  /** The `restart` of the offer it comes from, so that the message after the install says to restart too. */
  readonly restart?: true;
}

/**
 * Run code that is in no cell, and keep it as a `ScratchEntry`. If the run is dropped from the queue,
 * the entry goes too, and the sender gets a `rejected` `run` of the entry's id, as for a cell.
 */
export interface ScratchOp {
  readonly type: "scratch";
  readonly source: string;
}

/** Make a scratch entry the notebook's last cell. It isn't run. Refused if a line of it would start another cell. */
export interface PromoteOp {
  readonly type: "promote";
  readonly entryId: CellId;
}

/**
 * Have each run of a code cell write a file, by changing the `pin` and `pin-size` on its marker. Runs nothing.
 * `path` starts at the project folder, and null removes both. `size` is as a person writes it, e.g. `800x500`.
 */
export interface PinOp {
  readonly type: "pin";
  readonly cellId: CellId;
  readonly path: string | null;
  /** Null: the figure's own size. */
  readonly size: string | null;
}

/** Ask for the kept runs of a code cell and of the versions it was edited from. Only the sender gets the `history`. */
export interface HistoryOp {
  readonly type: "history";
  readonly cellId: CellId;
}

/** Ask for the saved versions of the notebook file. Only the sender gets the `fileHistory`. */
export interface FileHistoryOp {
  readonly type: "fileHistory";
}

/**
 * Make the notebook a saved version again, as edits would: a `snapshot` follows. Cells keep their ids, and so
 * their outputs, where they match, and nothing runs. The text it replaces is kept as a version first, and a
 * `rejected` comes instead if it can't be.
 */
export interface RestoreOp {
  readonly type: "restore";
  /** A `SavedVersion`'s. */
  readonly id: number;
}

/** Ask for the live kernel's globals. Runs no cell. Only the sender gets the `globals`, once the running cell ends. */
export interface GlobalsOp {
  readonly type: "globals";
}

/**
 * Ask the live kernel for the names that complete the one at `cursor`, an offset into `code` in UTF-16 code units.
 * Runs no cell. Only the sender gets the `complete`, with its `reqId`, and it is empty at once unless the kernel is idle.
 */
export interface CompleteOp {
  readonly type: "complete";
  readonly reqId: number;
  readonly code: string;
  readonly cursor: number;
}

/**
 * Ask the live kernel for help on the name at `cursor`, in UTF-16 code units too. Runs no cell. Only the sender gets
 * the `inspect`, with its `reqId`, and it is empty at once unless the kernel is idle.
 */
export interface InspectOp {
  readonly type: "inspect";
  readonly reqId: number;
  readonly code: string;
  readonly cursor: number;
}

export type ClientOp =
  | EditOp
  | InsertOp
  | MoveOp
  | DeleteOp
  | PinOp
  | RunOp
  | InterruptOp
  | CancelOp
  | RestartOp
  | InstallOp
  | ScratchOp
  | PromoteOp
  | HistoryOp
  | FileHistoryOp
  | RestoreOp
  | GlobalsOp
  | CompleteOp
  | InspectOp;

// ── server → clients ─────────────────────────────────────────────────────────

/** A project's Python environment: what made it, and its Python, e.g. `3.12`. */
export interface PythonEnv {
  readonly tool: "uv" | "venv";
  readonly python: string;
}

/**
 * The whole document: sent on connect and after an external change is
 * reparsed. On connect it is followed by the kernel state, then each cell's
 * latest run replayed (runStarted, output..., vars, runFinished), then a
 * `freshness` message listing the non-fresh cells (if any), then a `pins`
 * message (if it lists any), then a `save` message if the last save failed,
 * then an `install` message for each install that still runs, then a `scratch`
 * message with the entries (if any), then a `terms` message (if any are
 * connected), so a client that joins late sees what the others see, then `joined`. A replayed
 * error has its traceback entries joined into one. A markdown cell has no run:
 * one that was code before shows no output. A scratch entry's run isn't replayed.
 */
export interface SnapshotBroadcast {
  readonly type: "snapshot";
  /** The server's `PROTOCOL_VERSION`. A client of another one stops, as it could wait for a message that never comes. */
  readonly protocol: number;
  readonly path: string;
  readonly cells: readonly CellView[];
  /** Counts the snapshots sent for outside changes to the file: 0 at first, 1 more with each, for late joiners too. Edits echo it. */
  readonly version: number;
  /** Read when the notebook opens. Absent if the environment doesn't say what it is. */
  readonly env?: PythonEnv;
}

export interface CellEditedBroadcast {
  readonly type: "cellEdited";
  readonly cellId: CellId;
  readonly source: string;
}

/** A cell's marker got other attributes. */
export interface CellAttrsBroadcast {
  readonly type: "cellAttrs";
  readonly cellId: CellId;
  readonly attrs: readonly CellAttr[];
}

export interface CellInsertedBroadcast {
  readonly type: "cellInserted";
  readonly after: CellId | null;
  readonly cell: CellView;
}

export interface CellMovedBroadcast {
  readonly type: "cellMoved";
  readonly cellId: CellId;
  readonly after: CellId | null;
}

export interface CellDeletedBroadcast {
  readonly type: "cellDeleted";
  readonly cellId: CellId;
}

/** A run began. `seq` is the run's increasing sequence number. */
export interface RunStartedBroadcast {
  readonly type: "runStarted";
  readonly cellId: CellId;
  readonly seq: number;
  /** The code it runs. The cell may have other code by now. */
  readonly source: string;
  /** Only in the copy for the client that asked for this run, and never in a replay. See `RunOp` for a late one. */
  readonly yours?: true;
}

export interface OutputBroadcast {
  readonly type: "output";
  readonly cellId: CellId;
  readonly seq: number;
  readonly output: Output;
}

export interface RunFinishedBroadcast {
  readonly type: "runFinished";
  readonly cellId: CellId;
  readonly seq: number;
  readonly status: RunStatus;
  readonly reads: DoneMessage["reads"];
  /** Why the database lacks a part of this run, and what to do. */
  readonly unrecorded?: string;
  /** Why the file that the cell is pinned to was not written, and what to do. Only with `ok`. */
  readonly pinError?: string;
  /** Which modules changed after the kernel imported them, so the run used their old code, and what to do. */
  readonly oldImports?: string;
}

/**
 * Each global that the cell's runs reported, as last reported, until the kernel removes it. A run that reports
 * none keeps them. All cells' are lost, so drop them, when the kernel is neither `idle` nor `busy`.
 */
export interface VarsBroadcast {
  readonly type: "vars";
  readonly cellId: CellId;
  readonly vars: readonly VarInfo[];
}

/** Freshness of the listed cells; cells not listed keep their state. */
export interface FreshnessBroadcast {
  readonly type: "freshness";
  readonly cells: readonly { readonly cellId: CellId; readonly state: Freshness }[];
}

/**
 * The state of each pinned file, sent whole when it changes. synced: it holds what this version of the cell
 * produced. stale: the cell is stale, its last run didn't write the file, or another version wrote it. A
 * pinned cell that isn't listed has never tried to write its file, and isn't stale.
 */
export interface PinsBroadcast {
  readonly type: "pins";
  readonly cells: readonly { readonly cellId: CellId; readonly state: PinState }[];
}

export type PinState = "synced" | "stale";

/**
 * Kernel state. `message` explains a stop, e.g. that in-memory state was lost, or says that a
 * run was not fully recorded. That can come mid-run with an unchanged state, and comes with the
 * `idle` or `dead` that the run ends in. A later run, restart, stop or crash replaces it, so
 * with `busy` it is about the run in progress.
 */
export interface KernelBroadcast {
  readonly type: "kernel";
  readonly state: KernelState;
  readonly message?: string;
}

/**
 * A cell was changed in the file and by a client at the same time. Sent after
 * the snapshot that holds both versions. `message` says what was kept and what to do.
 */
export interface ConflictBroadcast {
  readonly type: "conflict";
  readonly cellId: CellId;
  readonly message: string;
}

/**
 * Edits are saved as they arrive, so only trouble is reported: why the last
 * save failed, or might not survive a power cut, and what to do. Null once
 * everything is safely in the file again.
 */
export interface SaveBroadcast {
  readonly type: "save";
  readonly error: string | null;
}

/** How an install that a client asked for goes: `installing`, then one of the others. No cell runs because of it. */
export interface InstallBroadcast {
  readonly type: "install";
  readonly package: string;
  readonly state: "installing" | "installed" | "failed";
  /** What happened and what to do, for people. */
  readonly message: string;
}

/** Scratch entries to add after those the client has, oldest first: all of them for one that joins, else a new one. */
export interface ScratchBroadcast {
  readonly type: "scratch";
  readonly entries: readonly ScratchEntry[];
}

/** A scratch entry was promoted, or its run was dropped from the queue. */
export interface ScratchRemovedBroadcast {
  readonly type: "scratchRemoved";
  readonly entryId: CellId;
}

/** How many clients with `&headless=1` and without `&readonly=1` are connected, such as `nb run` and `nb attach`. Sent when that changes. */
export interface TermsBroadcast {
  readonly type: "terms";
  readonly count: number;
}

/** Sent instead of a snapshot when the notebook can't be opened; the connection then closes. */
export interface OpenFailedBroadcast {
  readonly type: "openFailed";
  readonly message: string;
}

/** A finished run of a cell, or of a version that the cell was edited from. */
export interface Version {
  readonly seq: number;
  /** When it started, in unix milliseconds. */
  readonly at: number;
  /** The code it ran. Null for a run from before nb kept that. */
  readonly source: string | null;
  /** As stored: a traceback is one entry, and an error has no `install` or `hint`. */
  readonly outputs: readonly Output[];
}

/** The answer to a `HistoryOp`, sent to its sender only. Oldest first; empty for a blank cell. */
export interface HistoryBroadcast {
  readonly type: "history";
  readonly cellId: CellId;
  readonly versions: readonly Version[];
}

/** A text of the notebook file that nb kept: one for each minute of saves, and each text that a save or restore replaced. */
export interface SavedVersion {
  readonly id: number;
  /** When it was last saved, in unix milliseconds. */
  readonly at: number;
}

/** The answer to a `FileHistoryOp`, sent to its sender only. Oldest first. */
export interface FileHistoryBroadcast {
  readonly type: "fileHistory";
  readonly versions: readonly SavedVersion[];
}

/** The answer to a `GlobalsOp`, sent to its sender only. Empty when no kernel runs, or it stopped before it answered. */
export interface GlobalsBroadcast {
  readonly type: "globals";
  readonly globals: readonly GlobalInfo[];
}

/**
 * The answer to a `CompleteOp`, sent to its sender only. `matches` replace the op's `code` from `start` to `end`, in
 * UTF-16 code units. Empty, at the op's `cursor` kept inside its code, when the kernel can't answer.
 */
export interface CompleteBroadcast {
  readonly type: "complete";
  readonly reqId: number;
  readonly matches: readonly string[];
  readonly start: number;
  readonly end: number;
}

/** The answer to an `InspectOp`, sent to its sender only: a signature, a blank line, then a docstring. Null when unknown. */
export interface InspectBroadcast {
  readonly type: "inspect";
  readonly reqId: number;
  readonly text: string | null;
}

/** Ends what a joining client is sent at once (see `SnapshotBroadcast`): what comes later is news. */
export interface JoinedBroadcast {
  readonly type: "joined";
}

/**
 * Sent only to the client whose op the server refused, saying why and what to do.
 * Also when runs it asked for were dropped from the queue: `op` then lists only those cells.
 */
export interface RejectedBroadcast {
  readonly type: "rejected";
  readonly op: ClientOp;
  readonly message: string;
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

export const FILE_LIMIT = 1000;

/** The body of `GET /api/health`. A server that predates `version` sends none. */
export interface ServerHealth {
  readonly ok: true;
  readonly pid: number;
  /** The server's `PROTOCOL_VERSION`. The CLI refuses a server of another one before it asks anything else. */
  readonly version: number;
}

/**
 * The body of `GET /api/listing?project=<absolute folder>`. `files` holds each entry under the folder that isn't a
 * folder, as a `/`-separated path relative to it, in a depth-first walk that sorts each folder's entries by code unit.
 * Names that start with `.`, and `__pycache__`, are left out and never entered. A symbolic link is listed, never
 * followed. At most `FILE_LIMIT` are listed, and `more` says that some were left out. `dependencies` is
 * `[project] dependencies` from the folder's `pyproject.toml`, as written and in order, or empty without it.
 * `settings` is the folder's `[tool.nb]`, as `ProjectSettings`.
 */
export interface ProjectListing {
  readonly files: readonly string[];
  readonly more: boolean;
  readonly dependencies: readonly string[];
  readonly settings: ProjectSettings;
}

/**
 * `[tool.nb]` in the project's `pyproject.toml`, null where the table lacks a key. It is the listing's `settings` and
 * the body of a `POST /api/settings` answer.
 */
export interface ProjectSettings {
  readonly "keep-versions": number | null;
  readonly "idle-timeout-minutes": number | null;
}

export type ProjectSetting = keyof ProjectSettings;

export type ServerBroadcast =
  | SnapshotBroadcast
  | CellEditedBroadcast
  | CellAttrsBroadcast
  | CellInsertedBroadcast
  | CellMovedBroadcast
  | CellDeletedBroadcast
  | RunStartedBroadcast
  | OutputBroadcast
  | RunFinishedBroadcast
  | VarsBroadcast
  | FreshnessBroadcast
  | PinsBroadcast
  | KernelBroadcast
  | ConflictBroadcast
  | SaveBroadcast
  | InstallBroadcast
  | ScratchBroadcast
  | ScratchRemovedBroadcast
  | TermsBroadcast
  | OpenFailedBroadcast
  | JoinedBroadcast
  | HistoryBroadcast
  | FileHistoryBroadcast
  | GlobalsBroadcast
  | CompleteBroadcast
  | InspectBroadcast
  | RejectedBroadcast;
