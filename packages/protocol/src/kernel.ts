// Messages between the server and a kernel: NDJSON on fd 3, one object per
// line, tagged by `type`. Field names are snake_case because the other end is
// Python. Binary output never rides in a message: the kernel writes it to
// `.nb/blobs/<sha256>` and sends only the hash.

/** Server-chosen id of one execute request; every kernel reply to it carries it. */
export type ExecId = string;

/** Hex sha256 of a blob in `.nb/blobs/`. */
export type BlobHash = string;

/**
 * One representation of an output. Text formats (text/plain, text/html,
 * text/csv, image/svg+xml) travel inline unless they are over 256 KiB;
 * binary ones (image/png) and large text travel as a blob hash.
 */
export type OutputData =
  | { readonly mime: string; readonly text: string; readonly blob?: never }
  | { readonly mime: string; readonly blob: BlobHash; readonly text?: never };

/**
 * A DataFrame's text/csv holds at most its first CSV_ROWS rows and CSV_COLUMNS columns, and is followed by FRAME_SHAPE,
 * whose text is the frame's rows and columns, as "5000×150". A pin's CSV holds all of a frame.
 */
export const CSV_ROWS = 1000;
export const CSV_COLUMNS = 100;
export const FRAME_SHAPE = "application/vnd.nb.shape";
/**
 * Then, unless the frame's columns have more than one level, FRAME_COLUMNS says what each column of its CSV is, in
 * order and joined by commas: `index` for each level of its index, then `number` for a column of ints or floats, as a
 * histogram needs, `float16` for one of numpy's float16, which pandas can't take as a scatter plot's x, and `other` for
 * the rest.
 */
export const FRAME_COLUMNS = "application/vnd.nb.columns";

/** The file that a run writes if it ends as `ok`. The extension says what: the cell's last figure, or else its value. */
export interface PinRequest {
  /** Starts at the project folder. */
  readonly path: string;
  /** The figure's size, in pixels of its own dpi. Absent: the one it has, trimmed. */
  readonly size?: { readonly width: number; readonly height: number };
  /** What the figure's dpi is multiplied by. */
  readonly scale: number;
}

// ── server → kernel ──────────────────────────────────────────────────────────

export interface ExecuteRequest {
  readonly type: "execute";
  readonly exec_id: ExecId;
  readonly code: string;
  readonly pin?: PinRequest;
}

/** Completions at `cursor`, an offset into `code` in UTF-16 code units, as in JavaScript strings. */
export interface CompleteRequest {
  readonly type: "complete";
  readonly req_id: string;
  readonly code: string;
  readonly cursor: number;
}

/** Help text for the name at `cursor`, in UTF-16 code units too. */
export interface InspectRequest {
  readonly type: "inspect";
  readonly req_id: string;
  readonly code: string;
  readonly cursor: number;
}

/** The kernel's globals. It runs no cell or user code, and answers once the running cell ends. */
export interface GlobalsRequest {
  readonly type: "globals";
  readonly req_id: string;
}

export interface ShutdownRequest {
  readonly type: "shutdown";
}

export type KernelRequest = ExecuteRequest | CompleteRequest | InspectRequest | GlobalsRequest | ShutdownRequest;

// ── kernel → server ──────────────────────────────────────────────────────────

/**
 * The first message of every process: it takes requests, and a SIGINT no longer ends it.
 * The server sends no code before this, so a run interrupted earlier never starts.
 */
export interface ReadyMessage {
  readonly type: "ready";
}

/** The run's code is about to start, and from now on a SIGINT interrupts it. Between `ready` and this one it is ignored. */
export interface StartedMessage {
  readonly type: "started";
  readonly exec_id: ExecId;
}

/** Printed text, in order. One message can join many writes, and can end in the middle of a line. */
export interface StreamMessage {
  readonly type: "stream";
  readonly exec_id: ExecId;
  readonly name: "stdout" | "stderr";
  readonly text: string;
}

/** An output shown during a run (a figure, a displayed object): alternatives of one output. */
export interface DisplayMessage {
  readonly type: "display";
  readonly exec_id: ExecId;
  readonly data: readonly OutputData[];
}

/**
 * The value of the cell's last expression, when it is not None: every
 * representation it offers, richest first, text/plain always last.
 */
export interface ResultMessage {
  readonly type: "result";
  readonly exec_id: ExecId;
  readonly data: readonly OutputData[];
}

/**
 * An exception. `exec_id` is null when the error is not tied to a run: a line
 * that isn't JSON, isn't an object, has an unknown `type` or lacks required
 * fields such as a string `exec_id` or `req_id` (`ename` is then
 * "ProtocolError"). Otherwise a failing `complete` or `inspect` sends an empty
 * `*_reply` with its `req_id`, never an error.
 */
export interface ErrorMessage {
  readonly type: "error";
  readonly exec_id: ExecId | null;
  readonly ename: string;
  readonly evalue: string;
  readonly traceback: readonly string[];
}

export type RunStatus = "ok" | "error" | "interrupted";

/**
 * Ends every run. `reads` lists, once each and as absolute paths, the existing
 * files the cell read (not those read while importing or inside Python's install).
 * The files of the modules it imported go in `imports`.
 */
export interface DoneMessage {
  readonly type: "done";
  readonly exec_id: ExecId;
  readonly status: RunStatus;
  readonly reads: readonly string[];
  /** The files the cell opened for writing or moved a file onto, as `reads` lists them. Only if there are any. */
  readonly writes?: readonly string[];
  /**
   * The files of the project modules that the cell's own `import` statements named, whether this run or an earlier one
   * loaded them, as `reads` lists paths. A file this kernel loaded is listed even once it is gone. Only if there are any.
   */
  readonly imports?: readonly string[];
  /** Those of `imports` whose file changed or went since this kernel last loaded it, so the cell ran old code. Only if there are any. */
  readonly old_imports?: readonly string[];
  /** Why the file of the request's `pin` was not written, and what to do. Only with `ok`. */
  readonly pin_error?: string;
}

/** One global, summarized for the inline hints (shape, len, dtype; kept short). */
export interface VarInfo {
  readonly name: string;
  readonly type: string;
  readonly summary: string;
}

/** Globals that are new or changed after a run, or bound by its top-level `=` statements, sent before its `done`. */
export interface VarsMessage {
  readonly type: "vars";
  readonly exec_id: ExecId;
  readonly vars: readonly VarInfo[];
  /** Globals reported before that are gone or can no longer be shown. Absent if none. */
  readonly removed?: readonly string[];
}

/**
 * Reply to `complete`: `matches` replace `code[start, end)`, in UTF-16 code units and always inside
 * the code. Empty when nothing matches or the request failed.
 */
export interface CompleteReply {
  readonly type: "complete_reply";
  readonly req_id: string;
  readonly matches: readonly string[];
  readonly start: number;
  readonly end: number;
}

/** Reply to `inspect`: null when nothing is known about the name or the request failed. */
export interface InspectReply {
  readonly type: "inspect_reply";
  readonly req_id: string;
  readonly text: string | null;
}

/**
 * A global of the kernel, by its type's name, as `DataFrame`. Only a numpy array and a pandas DataFrame have a
 * `shape`, and only a DataFrame has `columns`. A column whose label isn't a plain built-in value is named by its
 * type, as `<Timestamp>`.
 */
export interface GlobalInfo {
  readonly name: string;
  readonly type: string;
  readonly shape?: readonly number[];
  readonly columns?: readonly { readonly name: string; readonly dtype: string }[];
}

/** Reply to `globals`, in the order names were first bound. As in the hints, no module, function, class or `_` name. */
export interface GlobalsReply {
  readonly type: "globals_reply";
  readonly req_id: string;
  readonly globals: readonly GlobalInfo[];
}

export type KernelMessage =
  | ReadyMessage
  | StartedMessage
  | StreamMessage
  | DisplayMessage
  | ResultMessage
  | ErrorMessage
  | DoneMessage
  | VarsMessage
  | CompleteReply
  | InspectReply
  | GlobalsReply;
