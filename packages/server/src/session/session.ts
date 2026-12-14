// One session per open notebook. It owns the document (cells with in-memory
// ids), the kernel, the connected clients and the run queue. Clients send
// operations; the session applies them (last edit wins between clients) and
// broadcasts the result to every client, the sender included. A refused
// operation gets a `rejected` reply sent to its sender only.
//
// A client that joins gets a snapshot, then the kernel state, then each
// cell's latest run replayed as runStarted / output / vars / runFinished, so a
// second tab, `nb attach` or `nb export` sees the same outputs (#12). `joined` ends
// what it gets at once (see `SnapshotBroadcast`). The outputs are read
// from SQLite. Variables are kept in memory and dropped when the kernel that
// holds them restarts or dies (#83). A cell's next run keeps them, as the kernel
// reports only those that changed or went. Markdown cells have no run to replay (#93).
// A new session starts with the latest run in SQLite of each code cell's hash, blank cells
// aside, and those runs show `order`, as no kernel of this session made them.
//
// Runs go one at a time, in the order requested; the code is taken when the
// run is requested. A cell that doesn't end `ok` drops the rest of its `run` op's
// cells, as `nb run` stops there. Each run is recorded in SQLite. Interrupt stops the running
// cell and drops the queue. Cancel does that too, but spares the runs of other
// clients. The kernel gets a run's code once it is `ready`, so a run interrupted
// before that ends here and its code never runs. An interrupt between that and
// the run's `started` is held on the run, and is gone with it. Restart and a
// kernel crash also end the running cell (as interrupted / error) so every
// runStarted gets its runFinished; runs requested during a restart wait for the
// new kernel (#65). A restart that fails leaves the kernel `dead` and drops them.
// A run whose start can't be recorded doesn't run: the queue is dropped and the
// kernel stays `idle`. If an output or the end of a run can't be recorded,
// clients still get it, with one notice per run in the kernel's message and again
// in `runFinished`, so the end is recorded before that is sent. The queue goes on.
// `closeStale` later ends a run whose end is missing in SQLite.
// If `.nb/nb.db` is deleted or replaced, the session refuses runs, and joins that
// need outputs, until the server restarts. It never opens the new file: run numbers
// would start over there, and earlier runs could show the outputs of others. A run
// during which that happens goes on and keeps its status, and its notice says so. The
// file is also checked at the run's end, as SQLite can go on writing to a deleted one.
// While the session's `nb.db-wal` or `nb.db-shm` is still where SQLite would look for it,
// no other notebook of the project can be opened.
// A session that lost only its `nb.db-wal` or `nb.db-shm` refuses the same runs and joins,
// as its connection can't get them back. Its writes may still reach `nb.db`, so the notice
// of a run during which that happens says that it may not have been recorded. Until that
// connection closes, no other notebook of the project can be opened either: SQLite would
// make new files for it, which this session's connection doesn't use.
// Whatever drops a queued run, the client that asked for it is told, so `nb run`
// never waits for a run that won't come.
//
// Idle shutdown: a kernel that has run nothing for the project's idle timeout
// is `stopped`. Outputs stay, marked `order` as after a restart or crash, and the
// next run or restart starts a new kernel.
//
// Follow mode: `follow(file)` watches the notebook file. When another program
// changes it, the session reparses it, matches the new cells to the old ones
// (so cells keep their ids and outputs), broadcasts a snapshot, re-runs only
// the changed code cells (edited or added), and marks the code cells below the
// first change as `order` without running them (core rule 6); a changed cell
// that can't run (dead or stopped kernel) shows as `stale`. So does one changed
// while only headless clients or none are connected: nobody would see or stop
// its re-run, and `nb run` would wait for it, then run the cell again. A changed
// cell's queued run is dropped, and so is the rest of any `run` op that queued,
// runs or ran the cell. A client's run of the same cell and code takes a queued
// re-run over, so the cell runs once, in the client's turn. It takes a running one
// over only as its op's first cell, as the rest of the op runs after it. Its client
// then gets the run's start and its outputs so far, from SQLite. If the file is
// deleted, the session keeps its document; the next save writes it back.
//
// Saving: every client edit is written to the followed file at once, and edits
// made during a save go into the next one. `disk` holds the cells as the file
// has them, so what isn't saved yet is the difference from it. An outside edit
// that arrives first is merged with that difference (`reload`): a cell changed
// on one side takes that side's version. A cell changed on both keeps the
// file's version, the client's goes into a new cell below it, and a `conflict`
// is broadcast. Nothing of the client's runs because of a merge (#89, #95). A cell's
// marker is merged apart from its text. One changed on both sides stays the file's.
// Each snapshot of an outside edit has a new `version`, and edits echo the last one
// their client saw. An edit older than the change the file made to its cell is late:
// it goes into a new cell below, as in a merge, and so do later ones against it.
//
// Lineage: SQLite gets a link between the hashes of a cell before and after an edit, so
// its output history follows it. A client sends an edit per keystroke, so its edits
// between two runs of a cell share one link. One that can't be stored is tried again after
// each operation and outside edit. No link starts or ends at a blank cell: all have one hash.
// The cell that a late edit goes into is linked from the version that its client edited, as a
// conflict copy of a merge is, and later late edits extend that link.
//
// History: each run keeps the code it ran. A `history` op gets its sender the finished runs of
// the cell's hash and of every hash that the links lead back to, oldest first. A blank cell gets
// none, as all blank cells share a hash.
//
// Globals, completion and help: a `globals` op asks the kernel, which answers once the running cell ends, and only the
// sender gets the answer. A `complete` or `inspect` op asks it only while it is idle, and else gets an empty answer at
// once, as a list that opened when a long run ended would be stale. Each answer is empty while no kernel runs, and
// when the kernel restarts, dies or stops before it answers.
//
// File history: SQLite keeps the text of each save. A client saves on each keystroke, so a save less
// than a minute after the first one of a row replaces that row's text. A save that replaces a text nb
// didn't write, as when the notebook was opened or edited outside, first keeps that text in a row of its
// own. If SQLite can't take it, the save goes ahead, and each later save tries again. A `restore` makes
// the notebook a kept text again, as a client's edits would: cells keep their ids where they match, and
// nothing runs. It first keeps the text that it replaces, which no save may have had, and is refused if
// it can't. The restored text starts a row of its own.
//
// Pruning: each time a client joins, SQLite keeps only the newest runs of each cell's
// lineage, and the runs that the cells show.
//
// Input files: after a run, the session watches the files the cell read
// (`done.reads`, minus system and cache folders). When one changes, that cell
// and the code cells below it become stale. Nothing runs. Watches report late, so
// each run starts with a check: else a cell that reads what the one above has just
// written would seem to have read it too early. A run's own write of a file, which the
// kernel reports in `done.writes`, doesn't make its cell stale, so a cell can save and read back.
// The project modules that a cell's `import` statements named (`done.imports`) are watched the
// same way. The kernel keeps a module's first code, so a run whose import finds the file changed
// since (`done.old_imports`) marks every cell that imported it stale, its own included, and its
// `runFinished` says to restart the kernel.
//
// Installs: a client can ask for a package, e.g. the one in an error's offer. All
// clients hear how it goes, and so does one that joins meanwhile. It goes on when
// the client that asked leaves, as a run does, and ends with the session.
//
// Scratch: code that a client runs without putting it in a cell is kept in a list of
// entries. Its run goes through the queue as a cell's does, with the entry's id. If the run
// is dropped from there, the entry goes too. Promoting an entry turns it into the last cell,
// with an id of its own, and runs nothing.
//
// Freshness (see freshness.ts) is recomputed after every change to the
// document, every run start and every lost kernel, and only cells whose
// state changed are broadcast. A joining client gets, after the replay, a
// `freshness` message listing the non-fresh cells.
//
// Pins: a run of a cell with a `pin` asks the kernel to write that file. SQLite keeps how the
// last try to write each file went, so the states of the pins outlive the session. Another
// notebook of the project can pin to the same file, so its session is told of each try. The list
// of the states is worked out with freshness and after each try, and broadcast when it changes.
import { createHash } from "node:crypto";
import { relative } from "node:path";
import { SQLiteError, type Database } from "bun:sqlite";
import { getAttr, isMarkerLine, markerLine, matchCells, parse, parseSize, serialize, withPin, type Cell, type Eol } from "@nb/format";
import type {
  CellId,
  CellView,
  ClientOp,
  CompleteBroadcast,
  DoneMessage,
  Freshness,
  GlobalsBroadcast,
  InspectBroadcast,
  InstallBroadcast,
  KernelMessage,
  KernelRequest,
  KernelState,
  Output,
  PinsBroadcast,
  PythonEnv,
  RunFinishedBroadcast,
  RunOp,
  RunStatus,
  ScratchEntry,
  ServerBroadcast,
  TermsBroadcast,
  VarsBroadcast,
} from "@nb/protocol";
import { PROTOCOL_VERSION } from "@nb/protocol";
import { followLinks, rememberFile, withoutWaiting } from "../db/db.ts";
import { installPackages } from "../kernel/env.ts";
import { textHash, type NotebookFile } from "./file.ts";
import { computeFreshness } from "./freshness.ts";
import { InputWatcher, writtenSince } from "./inputs.ts";
import { withModuleAdvice } from "./missing.ts";
import { pinKey, pinOf, pinProblem, type Pin } from "./pins.ts";
import { RunStore, type PinTry, type PinWrite } from "./runs.ts";

/** A connected client: the session only ever sends to it. */
export interface SessionClient {
  /** It runs the cells itself, so an outside save re-runs none for it. */
  readonly headless?: boolean;
  /** It runs code from a terminal, as `nb run` and `nb attach` do. Clients hear how many are connected. */
  readonly term?: boolean;
  send(message: ServerBroadcast): void;
}

/** What the session needs from a kernel; KernelProcess provides it. */
export interface SessionKernel {
  /** The current process sent its `ready`. False again as soon as a new one is spawned. */
  readonly ready: boolean;
  send(request: KernelRequest): void;
  onMessage(listener: (message: KernelMessage) => void): () => void;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null, error?: string) => void): () => void;
  /** Only for a run that sent `started`. */
  interrupt(): void;
  /** Resolves once the new process runs, or to why it could not start and what to do. */
  restart(): Promise<string | undefined>;
  /** End the process; `restart` starts a new one. */
  stop(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface SessionOptions {
  /** The project folder: cells import from it, and packages go into its `.venv`. */
  readonly project: string;
  /** Notebook path relative to the project; also its key in the database. */
  readonly path: string;
  /** The notebook file's text. */
  readonly text: string;
  /** The session owns the kernel and this database connection: `close` ends both. */
  readonly kernel: SessionKernel;
  readonly db: Database;
  /** Stop the kernel once it has been idle this long. Absent: never. */
  readonly idleTimeoutMinutes?: number | undefined;
  /** How many runs of each lineage to keep in the database. Absent: all. */
  readonly keepVersions?: number | undefined;
  /** Only send outputs to the clients and keep none, so one that joins later gets none, and no pinned file is written. */
  readonly dropOutputs?: boolean;
  /** What clients are told of the project's `.venv`. */
  readonly env?: PythonEnv | undefined;
  /** The project's other open sessions, whose cells may be pinned to the same files. Absent: none. */
  readonly others?: () => readonly Session[];
  readonly now?: () => number;
}

interface DocCell {
  readonly id: CellId;
  cell: Cell;
  /** Freshness stamps (see freshness.ts): when it changed, when a cell above was deleted. */
  changedAt?: number;
  orderedAt?: number;
  /** When a file its last run read changed. */
  inputsChangedAt?: number;
  /** The snapshot version in which the file last changed its source. Edits against an older one are late. */
  fileVersion?: number;
  /** The cell as it was before that change: what late edits were made to. */
  beforeFile?: Cell;
  /** The cell below it that holds late edits. */
  lateCopy?: CellId;
  /** What clients have edited since it last ran or the file changed it. */
  edit?: Edit;
}

/** One edit of a cell, or all that clients made between two of its runs. */
interface Edit {
  readonly from: Cell;
  to: Cell;
  /** When the last of them was made. It may be stored only after the cell has run again. */
  at: number;
  /** Its row in `lineage`. */
  row: number | null;
}

interface QueuedRun {
  readonly cellId: CellId;
  readonly code: string;
  readonly hash: string;
  readonly pin: Pin | null;
  /** The client that asked for it. Absent for a re-run after an outside save. */
  readonly from?: SessionClient;
  /** The `run` op that asked for it, whose later cells don't run once it fails. */
  readonly op?: RunOp;
}

interface StartedRun extends QueuedRun {
  /** A client's run of the same code takes over a re-run after an outside save, see `takeOver`. */
  from?: SessionClient | undefined;
  op?: RunOp | undefined;
  /** The file it is to write. Null also if it can't be, which `pinError` explains. */
  readonly pin: Pin | null;
  pinError?: string | undefined;
  readonly seq: number;
  readonly execId: string;
  readonly startedAt: number;
  /** `Date.now()` as it started, to compare with file times. `startedAt` is by the session's clock, which tests set. */
  readonly since: number;
  /** The watched files the watch saw change while it ran, as a whole-second mtime can date a change before `since`. */
  readonly changedInputs: Set<string>;
  /** The kernel sent its `started`, so an interrupt reaches it. */
  interruptible: boolean;
  /** It was interrupted. If that came before `started`, the kernel is told then. */
  stopped: boolean;
  /** How many outputs it has in SQLite. */
  outputs: number;
  /** Why SQLite lacks a part of it, as the clients were told. */
  unrecorded?: string;
  /** What this run and the cell's earlier ones reported. Absent once the kernel that held them is gone. */
  vars?: VarsBroadcast;
  /** Absent while it runs. */
  finished?: RunFinishedBroadcast;
}

/** What the kernel's answer to an op becomes, and what that op gets when the kernel can't answer. */
type Answer = GlobalsBroadcast | CompleteBroadcast | InspectBroadcast;

const DELETED_FIRST = "The cell was not run, because it was deleted first. Add it back if you need it.";
const FAILED_FIRST = "The cells after the one that failed were not run. Fix it, then run them again.";
const CHANGED_FIRST = "The cells after one that changed in the file were not run, as they would miss its new code. Run them again.";
const STOP_SERVER = 'Run "nb server stop", then open the notebook again. This stops all kernels, so their variables are lost.';
const LOST_ADVICE = `${STOP_SERVER} Recent runs may be missing from the database.`;
const EDIT_BELOW = "The cell above changed in the file before an edit made here was saved. This cell holds the edit. Keep one and delete the other.";
/** A pinned figure gets twice its own dpi. */
const PIN_SCALE = 2;
const PIN_LOST ="This cell's marker also changed in the file, so its pin was not changed here. Set the pin again if you still want it.";
/** How long the saves that share a `file_history` row may go on. */
const VERSION_MS = 60_000;

/** Each cell's `cellHash`. It can't go out of date, as a change to a cell makes a new `Cell`. */
const hashes = new WeakMap<object, string>();

/**
 * A content hash for a cell: everything that changes what a run does. Kind
 * and source, and `pin` and `pin-size`, since a run writes the pinned file (#50).
 * Other attrs (`name`, `hide`, `skip`) don't change a run, nor does a final
 * newline, which saving adds to a source without one.
 */
export function cellHash(cell: Pick<Cell, "kind" | "source" | "attrs">): string {
  let hash = hashes.get(cell);
  if (hash === undefined) {
    const pin = getAttr(cell, "pin")?.value ?? "";
    const size = getAttr(cell, "pin-size")?.value;
    // Without a size the hash is the one that databases already hold.
    const kind = size === undefined ? cell.kind : `${cell.kind} ${size}`;
    hash = createHash("sha256").update(`${kind}\n${pin}\n${dropFinalNewline(cell.source)}`).digest("hex");
    hashes.set(cell, hash);
  }
  return hash;
}

function dropFinalNewline(source: string): string {
  return source.endsWith("\n") ? source.slice(0, -1) : source;
}

function sameSource(a: Pick<Cell, "source">, b: Pick<Cell, "source">): boolean {
  return dropFinalNewline(a.source) === dropFinalNewline(b.source);
}

function isBlank({ source }: Pick<Cell, "source">): boolean {
  return source.trim() === "";
}

/** `order`, plus the ids only `other` has, each placed after the one before it there. */
function weave(order: readonly CellId[], other: readonly CellId[]): CellId[] {
  const woven = [...order];
  other.forEach((id, i) => {
    const before = other[i - 1];
    if (!woven.includes(id)) woven.splice(before === undefined ? 0 : woven.indexOf(before) + 1, 0, id);
  });
  return woven;
}

export class Session {
  private readonly project: string;
  readonly path: string;
  private readonly kernel: SessionKernel;
  /** Undo the kernel subscriptions. */
  private readonly unsubscribe: readonly (() => void)[];
  private readonly db: Database;
  private readonly dbGone: () => boolean;
  /** `nb.db-wal` and `nb.db-shm`, by how their names end. Empty if the database isn't in WAL mode. */
  private readonly walFiles: readonly { readonly end: string; readonly gone: () => boolean }[];
  private dbClosed = false;
  private readonly runs: RunStore;
  private readonly now: () => number;
  private eol: Eol;
  private bom: boolean;
  private file: NotebookFile | null = null;
  private cells: DocCell[];
  /** The cells as the file has them; `cells` differs from it by what isn't saved yet. */
  private disk: readonly Pick<Readonly<DocCell>, "id" | "cell">[];
  /** The last save requested. Saves run one after another, and never reject. */
  private saved: Promise<void> = Promise.resolve();
  /** Why the last save failed or might not last, as last broadcast. */
  private saveError: string | null = null;
  /** The `file_history` row that saves go into, since when, and the hash of its text. Null: the next save starts one. */
  private savedRow: { readonly id: number; readonly since: number; readonly hash: string } | null = null;
  /** The text in the file that nb didn't write, until a save is about to replace it. */
  private unkept: string | null;
  /** Texts that a save replaced, or was about to, and that nb.db hasn't kept yet, oldest first. */
  private readonly toKeep: string[] = [];
  /** Aborts when the session closes, which also ends its installs. */
  private readonly closing = new AbortController();
  /** Set once the session closes. */
  private closed: Promise<void> | undefined;
  /** The installs that still run, by package. */
  private readonly installing = new Map<string, InstallBroadcast>();
  private scratch: readonly ScratchEntry[] = [];
  private nextId = 1;
  /** Snapshots sent for outside edits so far. */
  private version = 0;
  private readonly clients = new Set<SessionClient>();
  private readonly queue: QueuedRun[] = [];
  private active: StartedRun | null = null;
  private restarting = false;
  private kernelState: KernelState = "idle";
  private kernelMessage: string | undefined;
  private readonly idleTimeoutMinutes: number | undefined;
  private readonly keepVersions: number | undefined;
  private readonly dropOutputs: boolean;
  private readonly env: PythonEnv | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** The run each cell's shown output came from. One restored from SQLite has only what SQLite keeps. */
  private readonly runOf = new Map<CellId, Pick<StartedRun, "seq" | "hash" | "code" | "vars" | "finished" | "op">>();
  /** Freshness as last broadcast; cells not in it are fresh. */
  private freshness = new Map<CellId, Freshness>();
  private readonly others: () => readonly Session[];
  /** The last try to write each pinned file of the project, by `pinKey`. */
  private readonly pinTries: Map<string, PinTry>;
  /** The states of the pins, as last broadcast. */
  private pins: PinsBroadcast["cells"] = [];
  /** The newest run seq issued; changes are stamped with it. */
  private clock = 0;
  /** The clock when the kernel was last restarted, crashed or stopped when idle, or the server restarted. */
  private kernelLostAt = -Infinity;
  /** The edits whose link in SQLite is missing or out of date. */
  private readonly unlinked = new Set<Edit>();
  /** The files each cell's last finished run read. */
  private readonly readsOf = new Map<CellId, readonly string[]>();
  /** Who sent each request that the kernel hasn't answered, by req_id, and the answer they get if none comes. */
  private readonly asked = new Map<string, { readonly from: SessionClient; readonly empty: Answer }>();
  private requests = 0;
  private readonly inputs = new InputWatcher((path) => this.inputChanged(path));

  constructor(options: SessionOptions) {
    this.project = options.project;
    this.path = options.path;
    this.kernel = options.kernel;
    this.db = options.db;
    this.dbGone = rememberFile(() => this.db.filename);
    this.walFiles = ["-wal", "-shm"]
      .map((end) => ({ end, gone: rememberFile(() => `${followLinks(this.db.filename)}${end}`) }))
      .filter(({ gone }) => !gone()); // one that was never there can't be lost
    this.runs = new RunStore(options.db);
    this.now = options.now ?? Date.now;
    this.idleTimeoutMinutes = options.idleTimeoutMinutes;
    this.keepVersions = options.keepVersions;
    this.dropOutputs = options.dropOutputs ?? false;
    this.env = options.env;
    const parsed = parse(options.text);
    this.eol = parsed.eol;
    this.bom = parsed.bom;
    this.cells = parsed.cells.map((cell) => ({ id: this.newId(), cell }));
    this.disk = this.cells.map(({ id, cell }) => ({ id, cell }));
    this.unkept = options.text;
    this.runs.closeStale(this.path);
    this.others = options.others ?? (() => []);
    this.pinTries = this.runs.pins();
    const latest = new Map(this.runs.latestRuns(this.path).map((run) => [run.hash, run]));
    for (const { id: cellId, cell } of this.cells) {
      const run = cell.kind === "code" && !isBlank(cell) ? latest.get(cellHash(cell)) : undefined;
      if (run === undefined) continue;
      const { seq, hash, status, source } = run;
      this.runOf.set(cellId, { seq, hash, code: source ?? cell.source, finished: { type: "runFinished", cellId, seq, status, reads: [] } });
      this.clock = Math.max(this.clock, seq);
      this.kernelLostAt = this.clock; // no kernel of this session holds what the restored runs left
    }
    this.updateFreshness();
    this.unsubscribe = [
      this.kernel.onMessage((message) => this.onKernelMessage(message)),
      this.kernel.onExit((code, signal, error) => this.onKernelExit(code, signal, error)),
    ];
    this.resetIdleTimer();
  }

  /** End the session: drop the clients and queued runs, save, and stop the watches and the kernel. Later calls wait for the first. */
  close(): Promise<void> {
    this.closed ??= this.shutDown();
    return this.closed;
  }

  private async shutDown(): Promise<void> {
    this.closing.abort();
    this.resetIdleTimer();
    this.clients.clear();
    this.queue.length = 0;
    for (const off of this.unsubscribe) off();
    await this.save(); // still watching, so an outside edit is merged first
    if (this.saveError !== null) console.error(`${this.path}: ${this.saveError}`); // no client is left to tell
    this.stopWatching();
    await this.kernel.shutdown();
    this.runs.closeStale(this.path); // the run the shutdown cut short
    this.db.close();
    this.dbClosed = true;
  }

  /**
   * Throw if another notebook of the project must not open the database now. SQLite would use this session's WAL
   * or the index of it for another `nb.db`, or give that notebook new ones that this session's connection doesn't use.
   */
  checkOtherOpen(): void {
    let why: string | undefined;
    if (this.dbGone()) why = this.walFiles.some(({ gone }) => !gone()) ? this.dbGoneAdvice(this.path) : undefined;
    else if (!this.dbClosed) why = this.walLost(this.path); // SQLite may delete both files at the last close
    if (why !== undefined) throw new Error(`The notebook was not opened, because ${why}`);
  }

  /** What happened to `.nb/nb.db` and what helps. */
  private dbGoneAdvice(notebook = "the notebook"): string {
    const shown = this.shownDb();
    return (
      `.nb/nb.db was deleted or replaced while ${notebook} was open. ${STOP_SERVER} ` +
      `If another nb.db was put in its place, delete ${shown}-wal and ${shown}-shm after the stop and before you open any notebook of the project, unless they came with the new file. Old ones would overwrite its data.`
    );
  }

  /** Why this session can't use its database any more, and what helps. `err` is what a failed read or write threw. */
  private dbLost(err?: unknown): string | undefined {
    if (this.dbGone()) return this.dbGoneAdvice();
    const lost = this.walLost();
    if (lost !== undefined) return lost;
    // Apple's SQLite never uses a file again that was moved or got a hard link, even if that is undone.
    if (err instanceof SQLiteError && err.code === "SQLITE_IOERR_VNODE") {
      const shown = this.shownDb();
      return `${shown}, ${shown}-wal or ${shown}-shm was moved, deleted or hard-linked while the notebook was open, and undoing that doesn't help. ${LOST_ADVICE}`;
    }
    return undefined;
  }

  /** Which of `nb.db-wal` and `nb.db-shm` is lost, and what helps. Undefined if neither is. */
  private walLost(notebook = "the notebook"): string | undefined {
    const lost = this.walFiles.find(({ gone }) => gone());
    if (lost === undefined) return undefined;
    return `${this.shownDb()}${lost.end} was deleted or replaced while ${notebook} was open. ${LOST_ADVICE}`;
  }

  /** How messages name the database. If `.nb/nb.db` is a link, the files next to it are where it leads. */
  private shownDb(): string {
    try {
      const file = followLinks(this.db.filename);
      return file === this.db.filename ? ".nb/nb.db" : file;
    } catch {
      return ".nb/nb.db"; // nb can't look where it leads, and a message must not fail for that
    }
  }

  /** The notebook as it should be saved. */
  text(): string {
    return serialize({ cells: this.cells.map((c) => c.cell), eol: this.eol, bom: this.bom });
  }

  /** Watch the notebook file and apply changes other programs make to it. */
  follow(file: NotebookFile): void {
    this.unfollow();
    this.file = file;
    file.watch((text) => this.reload(text));
  }

  /** Apply an outside change to the file now, instead of when the watcher notices it. */
  async checkFile(): Promise<void> {
    await this.file?.check();
  }

  unfollow(): void {
    this.file?.close();
    this.file = null;
  }

  /** Stop watching the notebook file and the cells' input files. */
  stopWatching(): void {
    this.unfollow();
    this.inputs.close();
  }

  /** Write what isn't saved yet to the followed file. */
  private save(): Promise<void> {
    this.saved = this.saved.then(() => this.writeUnsaved());
    return this.saved;
  }

  private async writeUnsaved(): Promise<void> {
    try {
      while (this.file !== null && this.unsaved()) {
        const cells = this.cells.map(({ id, cell }) => ({ id, cell }));
        const text = this.text();
        if (this.unkept !== null) this.toKeep.push(this.unkept);
        this.unkept = null;
        while (this.toKeep.length > 0 && this.keepVersion(this.toKeep[0]!, true)) this.toKeep.shift();
        // When false, `reload` has merged an outside edit: save the result.
        if (await this.file.save(text)) {
          this.disk = cells;
          this.keepVersion(text, false);
        }
      }
      const unsynced = this.file?.syncError ?? null;
      this.setSaveError(
        unsynced && `The notebook was saved, but a power cut now could undo that: ${sentence(unsynced)} Fix this, then edit any cell to save again.`,
      );
    } catch (err) {
      this.setSaveError(`The notebook could not be saved: ${sentence(err as Error)} Your edits are only in memory. Fix this, then edit any cell to save them all.`);
    }
  }

  private unsaved(): boolean {
    const { cells, disk } = this;
    return cells.length !== disk.length || cells.some(({ id, cell }, i) => id !== disk[i]?.id || cell !== disk[i]?.cell);
  }

  private setSaveError(error: string | null): void {
    if (error === this.saveError) return;
    this.saveError = error;
    this.broadcast({ type: "save", error });
  }

  /** Apply an external change: reparse, match, merge with unsaved edits, broadcast, re-run what changed. */
  reload(text: string): void {
    this.version += 1;
    this.savedRow = null;
    this.unkept = text;
    const parsed = parse(text);
    const before = this.disk;
    const matches = matchCells(
      before.map(({ cell }) => ({ hash: cellHash(cell), source: cell.source })),
      parsed.cells.map((cell) => ({ hash: cellHash(cell), source: cell.source })),
    );
    const next = new Map(this.cells.map((c) => [c.id, c]));
    const disk: { id: CellId; cell: Cell }[] = [];
    const fileOrder: CellId[] = [];
    const changed = new Set<CellId>(); // cells that take a new version from the file
    const removedAt: number[] = []; // old indexes of removed cells
    const conflicts: ServerBroadcast[] = [];
    const conflict = (cellId: CellId, message: string): void => void conflicts.push({ type: "conflict", cellId, message });
    for (const match of matches) {
      const old = match.status === "added" ? undefined : before[match.oldIndex];
      const mine = old === undefined ? undefined : next.get(old.id);
      const myEdit = old !== undefined && mine !== undefined && !sameSource(mine.cell, old.cell) ? mine.cell : null;
      const myMarker = old !== undefined && mine !== undefined && markerLine(mine.cell) !== markerLine(old.cell) ? mine.cell : null;
      if (match.status === "removed") {
        if (mine === undefined) continue; // a client deleted it too
        if (myEdit !== null || myMarker !== null) {
          conflict(mine.id, "This cell was removed from the file before an edit made here was saved, so it was kept. Delete it if you don't need it.");
          continue;
        }
        if (this.leftState(mine)) removedAt.push(match.oldIndex);
        next.delete(mine.id);
        this.runOf.delete(mine.id);
        this.readsOf.delete(mine.id);
        this.dropQueued(DELETED_FIRST, (run) => run.cellId === mine.id);
        continue;
      }
      const cell = parsed.cells[match.newIndex];
      if (cell === undefined) continue;
      const id = old?.id ?? this.newId();
      disk.push({ id, cell });
      if (old !== undefined && mine === undefined) {
        if (match.status === "kept") continue; // deleted by a client, untouched in the file
        conflict(id, "This cell was deleted here, but it changed in the file before that was saved, so it is back. Delete it again if you don't need it.");
      }
      fileOrder.push(id);
      const keepMine = myEdit !== null && old !== undefined && sameSource(cell, old.cell);
      const merged: DocCell = { ...mine, id, cell: keepMine ? { ...cell, source: myEdit.source } : cell };
      if (myMarker !== null && old !== undefined && markerLine(cell) !== markerLine(myMarker)) {
        if (markerLine(cell) === markerLine(old.cell)) merged.cell = { ...merged.cell, attrs: myMarker.attrs };
        else conflict(id, PIN_LOST);
      }
      if (mine !== undefined && !sameSource(merged.cell, mine.cell)) {
        merged.fileVersion = this.version;
        merged.beforeFile = mine.cell;
        delete merged.lateCopy; // it holds edits against the text before
      }
      if (match.status !== "kept") {
        merged.changedAt = this.clock;
        const was = mine ?? old;
        if (was !== undefined) this.unlinked.add({ from: was.cell, to: merged.cell, at: this.now(), row: null });
        delete merged.edit;
        if (!keepMine) changed.add(id);
      }
      next.set(id, merged);
      if (myEdit !== null && !keepMine && !sameSource(myEdit, cell)) {
        const copy = this.newCell(myEdit.kind, myEdit.source);
        merged.lateCopy = copy.id;
        next.set(copy.id, copy);
        fileOrder.push(copy.id);
        conflict(copy.id, EDIT_BELOW);
      }
    }
    // The clients' order stands unless the file was reordered too.
    const oldIndexes = matches.flatMap((m) => (m.status === "kept" || m.status === "edited" ? [m.oldIndex] : []));
    const reordered = oldIndexes.some((index, i) => index < (oldIndexes[i - 1] ?? -1));
    const myOrder = this.cells.flatMap((c) => (next.has(c.id) ? [c.id] : []));
    const order = reordered ? weave(fileOrder, myOrder) : weave(myOrder, fileOrder);
    this.cells = order.flatMap((id) => next.get(id) ?? []);
    this.disk = disk;
    this.eol = parsed.eol;
    this.bom = parsed.bom;
    this.watchInputs();
    // Cells below a removed code cell that ran lost something that ran above them.
    for (const oldIndex of removedAt) {
      const below = new Set(oldIndexes.flatMap((index) => (index > oldIndex ? [before[index]?.id] : [])));
      const from = this.cells.findIndex((c) => below.has(c.id));
      if (from !== -1) for (const cell of this.cells.slice(from)) cell.orderedAt = this.clock;
    }
    // A queued run of a changed cell holds code that is no longer in the file. The rest of its op, or of the op
    // that runs or ran the cell, would miss the new code, as after a failure.
    const cut = new Set(this.cells.flatMap(({ id }) => (changed.has(id) ? (this.runOf.get(id)?.op ?? []) : [])));
    const after = new Set<QueuedRun>();
    for (const run of this.queue) {
      if (run.op === undefined) continue;
      if (cut.has(run.op)) after.add(run);
      else if (changed.has(run.cellId)) cut.add(run.op);
    }
    const followed = [...this.clients].some((client) => !client.headless);
    // In a new kernel they would miss the variables of the cells above, and replace good outputs with errors.
    const reruns = followed && this.kernelState !== "dead" && this.kernelState !== "stopped";
    const rerun = reruns ? this.cells.filter((c) => changed.has(c.id) && c.cell.kind === "code") : [];
    this.dropQueued("The cell was not run with its old code, because it changed in the file first. It will run with its new code.", (run) =>
      rerun.some(({ id }) => id === run.cellId),
    );
    this.dropQueued("The cell was not run, because it changed in the file first. Run the cell again.", (run) => changed.has(run.cellId));
    this.dropQueued(CHANGED_FIRST, (run) => after.has(run));
    this.broadcast(this.snapshot());
    for (const message of conflicts) this.broadcast(message);
    void this.save(); // the clients' side of the merge

    this.updateFreshness(); // changed cells go stale, cells below go order
    if (rerun.length > 0) {
      for (const { id, cell } of rerun) this.queue.push({ cellId: id, code: cell.source, hash: cellHash(cell), pin: pinOf(cell) });
      this.pump();
    }
    this.storeLinks();
  }

  /** Cell ids in document order. */
  cellIds(): CellId[] {
    return this.cells.map((c) => c.id);
  }

  cellHashes(): string[] {
    return this.cells.map(({ cell }) => cellHash(cell));
  }

  /** Connect a client: it gets the current state at once. Returns a function that disconnects it. */
  join(client: SessionClient): () => void {
    const replay = this.replay(); // first, as it can throw
    this.clients.add(client);
    client.send(this.snapshot());
    client.send(this.kernelBroadcast());
    for (const message of replay) client.send(message);
    const notFresh = [...this.freshness].map(([cellId, state]) => ({ cellId, state }));
    if (notFresh.length > 0) client.send({ type: "freshness", cells: notFresh }); // #78
    if (this.pins.length > 0) client.send({ type: "pins", cells: this.pins });
    if (this.saveError !== null) client.send({ type: "save", error: this.saveError });
    for (const message of this.installing.values()) client.send(message);
    if (this.scratch.length > 0) client.send({ type: "scratch", entries: this.scratch });
    const terms = this.terms();
    if (terms.count > 0) client.send(terms);
    client.send({ type: "joined" });
    if (client.term === true) for (const other of this.clients) if (other !== client) other.send(terms);
    this.pruneRuns();
    return () => {
      if (this.clients.delete(client) && client.term === true) this.broadcast(this.terms());
    };
  }

  private terms(): TermsBroadcast {
    return { type: "terms", count: [...this.clients].filter((client) => client.term === true).length };
  }

  /** The runs whose outputs the cells show. Throws if the database they are in is lost. */
  shownRuns(): number[] {
    const lost = this.dbLost();
    if (lost !== undefined) throw new Error(`Nothing was removed, because ${lost}`);
    return [...this.runOf.values()].map(({ seq }) => seq);
  }

  /** Delete the notebook's old runs from SQLite. What can't be deleted stays for the next time. */
  private pruneRuns(): void {
    const keep = this.keepVersions;
    if (keep === undefined || this.dbLost() !== undefined) return;
    try {
      withoutWaiting(this.db, () => void this.runs.prune(this.path, keep, this.cellHashes(), new Set(this.shownRuns())));
    } catch (err) {
      console.error(`${this.path}: old runs were not removed: ${sentence(err as Error)}`);
    }
  }

  /** The latest run of each code cell, as messages for a joining client. */
  private replay(): ServerBroadcast[] {
    const messages: ServerBroadcast[] = [];
    for (const { id: cellId, cell } of this.cells) {
      const run = this.runOf.get(cellId);
      if (run === undefined || cell.kind !== "code") continue;
      const lost = this.dbLost();
      if (lost !== undefined) throw new Error(`The notebook's outputs could not be read, because ${lost}`);
      const { seq, code, vars, finished } = run;
      messages.push({ type: "runStarted", cellId, seq, source: code });
      try {
        for (const output of this.runs.outputs(seq)) messages.push({ type: "output", cellId, seq, output: withModuleAdvice(output, this.project, this.path) });
      } catch (err) {
        const lost = this.dbLost(err);
        if (lost !== undefined) throw new Error(`The notebook's outputs could not be read, because ${lost}`);
        throw new Error(`The notebook's outputs could not be read from .nb/nb.db: ${sentence(err as Error)} Fix this, then open the notebook again.`);
      }
      if (vars !== undefined) messages.push(vars);
      if (finished !== undefined) messages.push(finished);
    }
    return messages;
  }

  /** Apply one operation from `from`. */
  apply(from: SessionClient, op: ClientOp): void {
    this.applyOp(from, op);
    this.storeLinks(); // after a run's start, which waits for a locked database
    this.updateFreshness();
    void this.save();
  }

  private applyOp(from: SessionClient, op: ClientOp): void {
    const problem = this.check(op);
    if (problem !== null) {
      from.send({ type: "rejected", op, message: problem });
      return;
    }
    switch (op.type) {
      case "edit": {
        const target = this.find(op.cellId);
        if (target === undefined) return;
        const late = target.fileVersion !== undefined && op.version < target.fileVersion && !sameSource(op, target.cell);
        const into = late ? this.cells.find((c) => c.id === target.lateCopy) : target;
        if (into === undefined) {
          // Made against text the file has since replaced: keep both, as `reload` does.
          const copy = this.newCell(target.cell.kind, op.source);
          copy.edit = { from: target.beforeFile!, to: copy.cell, at: this.now(), row: null }; // set with `fileVersion`
          this.unlinked.add(copy.edit);
          target.lateCopy = copy.id;
          this.cells.splice(this.indexAfter(target.id), 0, copy);
          this.broadcast({ type: "cellInserted", after: target.id, cell: view(copy) });
          this.broadcast({ type: "conflict", cellId: copy.id, message: EDIT_BELOW });
          return;
        }
        this.change(into, { ...into.cell, source: op.source });
        into.changedAt = this.clock;
        this.broadcast({ type: "cellEdited", cellId: into.id, source: op.source });
        return;
      }
      case "insert": {
        const cell = this.newCell(op.kind, op.source);
        this.cells.splice(this.indexAfter(op.after), 0, cell);
        this.broadcast({ type: "cellInserted", after: op.after, cell: view(cell) });
        return;
      }
      case "move": {
        const index = this.cells.findIndex((c) => c.id === op.cellId);
        const [moved] = this.cells.splice(index, 1);
        if (moved === undefined) return;
        this.cells.splice(this.indexAfter(op.after), 0, moved);
        this.broadcast({ type: "cellMoved", cellId: op.cellId, after: op.after });
        return;
      }
      case "delete": {
        const index = this.cells.findIndex((c) => c.id === op.cellId);
        const deleted = this.cells[index];
        this.cells = this.cells.filter((c) => c.id !== op.cellId);
        if (deleted !== undefined && this.leftState(deleted)) for (const cell of this.cells.slice(index)) cell.orderedAt = this.clock;
        this.dropQueued(DELETED_FIRST, (run) => run.cellId === op.cellId);
        this.runOf.delete(op.cellId);
        this.readsOf.delete(op.cellId);
        this.watchInputs();
        this.broadcast({ type: "cellDeleted", cellId: op.cellId });
        return;
      }
      case "pin": {
        const target = this.find(op.cellId);
        if (target === undefined) return;
        this.change(target, { ...target.cell, attrs: withPin(target.cell.attrs, op.path, op.size === null ? null : parseSize(op.size)) });
        this.broadcast({ type: "cellAttrs", cellId: op.cellId, attrs: target.cell.attrs });
        return;
      }
      case "run": {
        for (const cellId of op.cellIds) {
          const target = this.find(cellId);
          if (target === undefined) continue;
          const run: QueuedRun = { cellId, code: target.cell.source, hash: cellHash(target.cell), pin: pinOf(target.cell), from, op };
          delete target.edit;
          // The running cell runs before the rest of the op, so only the op's first can take it over.
          if (cellId === op.cellIds[0] && this.takeOver(run)) continue;
          const rerun = this.queue.findIndex((queued) => isRerunOf(queued, run));
          if (rerun !== -1) this.queue.splice(rerun, 1);
          this.queue.push(run);
        }
        this.pump();
        return;
      }
      case "interrupt": {
        this.dropQueued("The code was not run, because the notebook was interrupted first. Run it again.");
        if (this.active !== null) this.interrupt(this.active);
        return;
      }
      case "cancel": {
        const ends = (run: QueuedRun): boolean => run.from === from || run.from === undefined;
        this.dropQueued("The code was not run, because it was cancelled first. Run it again if you need it.", ends);
        if (this.active !== null && ends(this.active)) this.interrupt(this.active);
        return;
      }
      case "restart": {
        void this.restart();
        return;
      }
      case "install": {
        void this.install(op.package, op.restart === true);
        return;
      }
      case "scratch": {
        const { source } = op;
        const id = this.newId();
        const entry: ScratchEntry = { id, source, at: this.now() };
        this.scratch = [...this.scratch, entry];
        this.broadcast({ type: "scratch", entries: [entry] }); // not the whole list, as a script can add thousands
        this.queue.push({ cellId: id, code: source, hash: cellHash({ kind: "code", source, attrs: [] }), pin: null, from });
        this.pump();
        return;
      }
      case "promote": {
        const entry = this.scratch.find((e) => e.id === op.entryId);
        if (entry === undefined) return;
        const after = this.cells.at(-1)?.id ?? null;
        const cell = this.newCell("code", entry.source);
        this.cells.push(cell);
        this.broadcast({ type: "cellInserted", after, cell: view(cell) }); // first, as the page focuses it once the entry is gone
        this.removeScratch(entry.id);
        return;
      }
      case "history": {
        const target = this.find(op.cellId);
        if (target === undefined) return;
        this.storeLinks(); // so that the latest edits lead back
        try {
          const runs = isBlank(target.cell) ? [] : this.runs.history(this.path, cellHash(target.cell));
          from.send({ type: "history", cellId: op.cellId, versions: runs.map((run) => ({ ...run, outputs: this.runs.outputs(run.seq) })) });
        } catch (err) {
          const lost = this.dbLost(err);
          const message = lost === undefined
            ? `The output history could not be read from .nb/nb.db: ${sentence(err as Error)} Fix this, then open it again.`
            : `The output history could not be read, because ${lost}`;
          from.send({ type: "rejected", op, message });
        }
        return;
      }
      case "fileHistory": {
        const versions = this.readHistory(from, op, () => this.runs.versions(this.path));
        if (versions !== undefined) from.send({ type: "fileHistory", versions });
        return;
      }
      case "restore": {
        const text = this.readHistory(from, op, () => this.runs.savedText(this.path, op.id));
        if (text === null) from.send({ type: "rejected", op, message: `${this.path} has no saved version ${op.id}. Pick one that its file history lists.` });
        else if (text !== undefined) this.restore(from, op, text);
        return;
      }
      case "globals": {
        const empty: Answer = { type: "globals", globals: [] };
        if (this.restarting || this.kernelState === "stopped" || this.kernelState === "dead") from.send(empty);
        else this.kernel.send({ type: "globals", req_id: this.ask(from, empty) }); // the kernel reads it once the running cell ends
        return;
      }
      case "complete":
      case "inspect": {
        const at = Math.min(Math.max(op.cursor, 0), op.code.length);
        const empty: Answer = op.type === "complete"
          ? { type: "complete", reqId: op.reqId, matches: [], start: at, end: at }
          : { type: "inspect", reqId: op.reqId, text: null };
        if (this.restarting || this.kernelState !== "idle") from.send(empty);
        else this.kernel.send({ type: op.type, req_id: this.ask(from, empty), code: op.code, cursor: op.cursor });
        return;
      }
    }
  }

  /** A new req_id for a kernel request whose answer goes to `from`, who gets `empty` if the kernel is gone first. */
  private ask(from: SessionClient, empty: Answer): string {
    const reqId = `ask-${++this.requests}`;
    this.asked.set(reqId, { from, empty });
    return reqId;
  }

  /** What `read` gets from the file history, or undefined once `from` is told why it could not be read. */
  private readHistory<T>(from: SessionClient, op: ClientOp, read: () => T): T | undefined {
    try {
      return read();
    } catch (err) {
      const lost = this.dbLost(err);
      const message = lost === undefined
        ? `The file history could not be read from .nb/nb.db: ${sentence(err as Error)} Fix this, then try again.`
        : `The file history could not be read, because ${lost}`;
      from.send({ type: "rejected", op, message });
      return undefined;
    }
  }

  /** Make the notebook `text`, as edits would, once the text that this replaces is kept. `text` starts a row. */
  private restore(from: SessionClient, op: ClientOp, text: string): void {
    try {
      this.keepReplaced(this.text());
    } catch (err) {
      const lost = this.dbLost(err);
      const message = lost === undefined
        ? `The notebook was not restored, as the text it would replace could not be kept in .nb/nb.db first: ${sentence(err as Error)} Fix this, then restore again.`
        : `The notebook was not restored, because ${lost}`;
      from.send({ type: "rejected", op, message });
      return;
    }
    const parsed = parse(text);
    const old = this.cells;
    const matches = matchCells(
      old.map(({ cell }) => ({ hash: cellHash(cell), source: cell.source })),
      parsed.cells.map((cell) => ({ hash: cellHash(cell), source: cell.source })),
    );
    const cells: DocCell[] = [];
    for (const match of matches) {
      const cell = match.status === "removed" ? undefined : parsed.cells[match.newIndex];
      if (cell === undefined) continue;
      const target = match.status === "added" ? undefined : old[match.oldIndex];
      if (target === undefined) {
        cells.push({ id: this.newId(), cell, changedAt: this.clock });
        continue;
      }
      if (match.status === "kept") target.cell = cell; // the same run, though `name` or `hide` may differ
      else {
        this.change(target, cell);
        target.changedAt = this.clock;
      }
      cells.push(target);
    }
    const kept = new Set(cells.map(({ id }) => id));
    old.forEach((removed, index) => {
      const { id } = removed;
      if (kept.has(id)) return;
      if (this.leftState(removed)) for (const below of old.slice(index + 1)) below.orderedAt = this.clock;
      this.dropQueued(DELETED_FIRST, (run) => run.cellId === id);
      this.runOf.delete(id);
      this.readsOf.delete(id);
    });
    this.cells = cells;
    this.eol = parsed.eol;
    this.bom = parsed.bom;
    this.watchInputs();
    this.broadcast(this.snapshot());
  }

  /** Keep a text of the notebook: one a save is about to have `replaced`, else a saved one. Says whether it is kept. A failure is only logged, as it mustn't stop a save. */
  private keepVersion(text: string, replaced: boolean): boolean {
    if (this.dbLost() !== undefined) return false;
    try {
      if (replaced) {
        this.keepReplaced(text);
        return true;
      }
      const hash = textHash(text);
      const row = this.savedRow;
      if (row?.hash === hash) return true;
      const at = this.now();
      const same = row !== null && at - row.since < VERSION_MS ? row : null;
      // Waiting for a locked database blocks every notebook, and this runs on each keystroke.
      withoutWaiting(this.db, () => {
        const id = this.runs.keepVersion(same?.id ?? null, this.path, at, hash, text);
        this.savedRow = { id, since: same?.since ?? at, hash };
      });
      return true;
    } catch (err) {
      console.error(`${this.path}: a saved version was not kept in its file history: ${sentence(err as Error)}`);
      return false;
    }
  }

  /** Keep `text`, which is about to be replaced, in a row of its own unless the latest row has it. Throws if it can't. */
  private keepReplaced(text: string): void {
    const hash = textHash(text);
    withoutWaiting(this.db, () => {
      if (this.runs.latestHash(this.path) !== hash) this.runs.keepVersion(null, this.path, this.now(), hash, text);
    });
    this.savedRow = null;
  }

  /** Why an operation can't be applied, or null when it can. */
  private check(op: ClientOp): string | null {
    const missing = (id: CellId): string =>
      `Cell ${id} no longer exists; it was probably deleted by another client. Reload the notebook and try again.`;
    const dead = this.kernelState === "dead" ? (this.kernelMessage ?? "The kernel isn't running. Restart the kernel to run cells again.") : null;
    switch (op.type) {
      case "edit":
      case "delete":
        return this.find(op.cellId) === undefined ? missing(op.cellId) : null;
      case "insert":
        return op.after !== null && this.find(op.after) === undefined ? missing(op.after) : null;
      case "move":
        if (this.find(op.cellId) === undefined) return missing(op.cellId);
        if (op.after === op.cellId) return "A cell can't be moved after itself. Pick another cell, or null for the top.";
        return op.after !== null && this.find(op.after) === undefined ? missing(op.after) : null;
      case "pin": {
        const cell = this.find(op.cellId)?.cell;
        if (cell === undefined) return missing(op.cellId);
        if (cell.kind !== "code") return `Cell ${op.cellId} is markdown, which has no output to pin. Pin code cells only.`;
        if (cell.invalidMarker !== undefined) return `The marker of cell ${op.cellId} can't be read, so its pin can't be changed. Fix "${cell.invalidMarker}" in the file first.`;
        if (op.path === null) return null;
        if (/[\r\n]/.test(op.path)) return "A pin's path can't have a line break. Remove it, then pin again.";
        return pinProblem(this.project, op.path, op.size);
      }
      case "run": {
        if (dead !== null) return dead;
        for (const id of op.cellIds) {
          const target = this.find(id);
          if (target === undefined) return missing(id);
          if (target.cell.kind !== "code") return `Cell ${id} is markdown, which doesn't run. Run code cells only.`;
        }
        return null;
      }
      case "scratch":
        return dead;
      case "history": {
        const cell = this.find(op.cellId)?.cell;
        if (cell === undefined) return missing(op.cellId);
        if (cell.kind !== "code") return `Cell ${op.cellId} is markdown, which has no outputs. Compare the versions of code cells only.`;
        const lost = this.dbLost();
        return lost === undefined ? null : `The output history could not be read, because ${lost}`;
      }
      case "fileHistory":
      case "restore": {
        const lost = this.dbLost();
        return lost === undefined ? null : `The file history could not be read, because ${lost}`;
      }
      case "promote": {
        const entry = this.scratch.find((e) => e.id === op.entryId);
        if (entry === undefined) return "This scratch entry is gone. It was probably promoted in another window. Look for it among the cells.";
        const marker = entry.source.split("\n").find(isMarkerLine); // in a cell, it would make every save fail
        if (marker === undefined) return null;
        return `This entry has a line that would start another cell in the file: "${marker}". Run its code again without that line, then promote that entry.`;
      }
      case "interrupt":
      case "cancel":
      case "restart":
      case "install":
      case "globals":
      case "complete":
      case "inspect":
        return null;
    }
  }

  private async install(name: string, restart: boolean): Promise<void> {
    if (this.installing.has(name)) return;
    const started: InstallBroadcast = { type: "install", package: name, state: "installing", message: `Installing ${name} in the project's environment.` };
    this.installing.set(name, started);
    this.broadcast(started);
    const { signal } = this.closing;
    const ended = await installPackages(this.project, [name], signal, signal, this.project, restart).then(
      (message) => ({ state: "installed", message }) as const,
      (err: Error) => ({ state: "failed", message: err.message }) as const,
    );
    this.installing.delete(name);
    this.broadcast({ type: "install", package: name, ...ended });
  }

  // ── runs ──────────────────────────────────────────────────────────────────

  /** Start the next queued run if the kernel is free, and a new kernel first if it was stopped. */
  private pump(): void {
    if (this.active !== null || this.restarting || this.closing.signal.aborted) return;
    if (this.kernelState === "stopped") {
      if (this.queue.length > 0) void this.restart();
      return;
    }
    const next = this.queue[0];
    if (next === undefined) {
      this.setKernelState("idle");
      return;
    }
    const lost = this.dbLost();
    if (lost !== undefined) {
      this.refuseQueue(`The code was not run, because ${lost}`);
      return;
    }
    this.inputs.check();
    const startedAt = this.now();
    const since = Date.now();
    let seq: number;
    try {
      seq = this.runs.start(this.path, next.hash, startedAt, next.code);
    } catch (err) {
      const why = this.dbLost(err) ?? `its run could not be recorded: ${sentence(err as Error)} Fix this, then run it again.`;
      this.refuseQueue(`The code was not run, because ${why}`);
      return;
    }
    this.queue.shift();
    this.clock = seq;
    const pin = this.dropOutputs ? null : next.pin;
    const pinError = pin === null ? null : pinProblem(this.project, pin.path, pin.size);
    const pinned = pinError === null ? { pin } : { pin: null, pinError };
    const vars = this.runOf.get(next.cellId)?.vars;
    this.active = { ...next, ...pinned, seq, execId: `run-${seq}`, startedAt, since, changedInputs: new Set(), interruptible: false, stopped: false, outputs: 0, vars };
    const told = this.kernelMessage !== undefined;
    this.kernelMessage = undefined; // a restart or crash notice is old news once a run starts
    if (told && this.kernelState === "busy") this.broadcast(this.kernelBroadcast()); // so is that of the queue's previous run
    else this.setKernelState("busy");
    if (this.find(next.cellId) !== undefined) this.runOf.set(next.cellId, this.active); // nothing would remove a scratch entry's
    for (const client of this.clients) {
      client.send({ type: "runStarted", cellId: next.cellId, seq, source: next.code, ...(client === next.from ? { yours: true } : {}) });
    }
    this.recordPin(this.active, { status: "pending" }); // in case the server ends before the run
    this.updateFreshness();
    if (this.kernel.ready) this.execute(this.active); // else its `ready` does
  }

  /** Drop the queue because no run can be recorded, and leave the kernel idle. */
  private refuseQueue(message: string): void {
    this.kernelMessage = message;
    this.dropQueued(message);
    this.kernelState = "idle";
    this.resetIdleTimer();
    this.broadcast(this.kernelBroadcast()); // not setKernelState: an idle kernel has a new message too
  }

  private execute(run: StartedRun): void {
    const { pin } = run;
    const size = parseSize(pin?.size ?? "");
    const pinned = pin === null ? {} : { pin: { path: pin.path, ...(size === null ? {} : { size }), scale: PIN_SCALE } };
    this.kernel.send({ type: "execute", exec_id: run.execId, code: run.code, ...pinned });
  }

  /**
   * Make the running re-run after an outside save `run`'s, if it runs the same cell and code. Its client gets what it
   * missed: the run's start, marked `yours`, and its outputs so far. Returns whether it did.
   */
  private takeOver(run: QueuedRun): boolean {
    const active = this.active;
    // Only SQLite has the outputs so far, so it must hold all of them. A stopped run would end the client's interrupted.
    if (active === null || !isRerunOf(active, run) || active.unrecorded !== undefined || active.stopped) return false;
    let outputs: Output[];
    try {
      outputs = this.runs.outputs(active.seq);
    } catch {
      return false; // the client's run is queued, and the queue says why if the database is lost
    }
    active.from = run.from;
    active.op = run.op;
    const { cellId, seq, code } = active;
    run.from?.send({ type: "runStarted", cellId, seq, source: code, yours: true });
    for (const output of outputs) run.from?.send({ type: "output", cellId, seq, output: withModuleAdvice(output, this.project, this.path) });
    return true;
  }

  /** Interrupt the active run: here if the kernel doesn't have its code yet, else once its code can take it. */
  private interrupt(run: StartedRun): void {
    run.stopped = true;
    if (!this.kernel.ready) this.end(run, "interrupted");
    else if (run.interruptible) this.kernel.interrupt();
  }

  private onKernelMessage(message: KernelMessage): void {
    if (message.type === "globals_reply" || message.type === "complete_reply" || message.type === "inspect_reply") {
      const { type, req_id, ...reply } = message;
      const asked = this.asked.get(req_id);
      this.asked.delete(req_id);
      if (asked !== undefined) asked.from.send({ ...asked.empty, ...reply });
      return;
    }
    const run = this.active;
    if (run === null) return;
    if (message.type === "ready") this.execute(run);
    if (!("exec_id" in message) || message.exec_id !== run.execId) return;
    switch (message.type) {
      case "started":
        run.interruptible = true;
        if (run.stopped) this.kernel.interrupt();
        return;
      case "stream":
        this.output(run, { kind: "stream", name: message.name, text: message.text });
        return;
      case "display":
      case "result":
        this.output(run, { kind: message.type, data: message.data });
        return;
      case "error":
        this.output(run, { kind: "error", ename: message.ename, evalue: message.evalue, traceback: message.traceback });
        return;
      case "vars": {
        const removed = message.removed ?? [];
        for (const other of this.runOf.values()) {
          if (other !== run && other.vars?.vars.some(({ name }) => removed.includes(name))) {
            other.vars = { ...other.vars, vars: other.vars.vars.filter(({ name }) => !removed.includes(name)) };
            this.broadcast(other.vars);
          }
        }
        const replaced = new Set([...removed, ...message.vars.map(({ name }) => name)]);
        const kept = run.vars?.vars.filter(({ name }) => !replaced.has(name)) ?? [];
        run.vars = { type: "vars", cellId: run.cellId, vars: [...kept, ...message.vars] };
        this.broadcast(run.vars);
        return;
      }
      case "done":
        run.pinError ??= message.pin_error;
        this.end(run, message.status, message);
        return;
    }
  }

  /** End the active run and start the next one. A run without its `done` used no file that nb knows of. */
  private end(run: StartedRun, status: RunStatus, done?: DoneMessage): void {
    this.finish(run, status, done);
    if (status !== "ok" && run.op !== undefined) this.dropQueued(FAILED_FIRST, (queued) => queued.op === run.op);
    this.pump();
  }

  private output(run: StartedRun, output: Output): void {
    if (!this.dropOutputs) {
      this.record(run, () => {
        this.runs.addOutput(run.seq, run.outputs, output);
        run.outputs += 1;
      });
    }
    this.broadcast({ type: "output", cellId: run.cellId, seq: run.seq, output: withModuleAdvice(output, this.project, this.path) });
  }

  /** Record how the write of a run's pinned file goes. */
  private recordPin(run: StartedRun, write: PinWrite): void {
    const { pin, hash } = run;
    if (pin === null) return;
    const key = pinKey(this.project, pin.path);
    this.record(run, () => this.runs.recordPin(key, this.path, hash, write, this.now()));
    // A pin that is `synced` stays so until the run's end, else its chip would flicker.
    const ended = run !== this.active;
    if (!ended && this.freshness.get(run.cellId) !== "stale") return;
    const last = { notebook: this.path, hash, written: write.status === "written" };
    this.pinTries.set(key, last);
    for (const other of this.others()) other.pinTried(key, last);
  }

  /** Another notebook of the project tried to write a pinned file. */
  private pinTried(key: string, last: PinTry): void {
    this.pinTries.set(key, last);
    this.updatePins();
  }

  /** Write part of a run to SQLite. The run goes on if that fails, and the clients are told once. */
  private record(run: StartedRun, write: () => void): void {
    try {
      // Waiting for a locked database blocks every notebook, so after one failed write a run no longer waits.
      if (run.unrecorded === undefined) write();
      else withoutWaiting(this.db, write);
    } catch (err) {
      if (run.unrecorded !== undefined || this.noteLoss(run, err)) return;
      const why = sentence(err as Error);
      if (this.restarting) this.setUnrecorded(run, `The end of the stopped cell's run could not be recorded: ${why} Fix this before you run cells.`);
      else this.setUnrecorded(run, `The cell's run was not fully recorded: ${why} Fix this, then run the cell again to record it.`);
    }
  }

  /** If the database was lost during a run, keep that as why SQLite lacks the run. Returns whether it was. */
  private noteLoss(run: StartedRun, err?: unknown): boolean {
    const lost = this.dbLost(err);
    if (lost === undefined) return false;
    const recorded = this.dbGone() ? "was not" : "may not have been"; // writes can reach an `nb.db` that is still there
    this.setUnrecorded(run, `The cell's run ${recorded} recorded, because ${lost}`);
    return true;
  }

  /** Keep why SQLite lacks a part of a run. A run's second notice only reaches clients with its end. */
  private setUnrecorded(run: StartedRun, message: string): void {
    const first = run.unrecorded === undefined;
    run.unrecorded = message;
    if (this.restarting) return; // the message at the end of the restart includes it
    this.kernelMessage = message;
    if (first) this.broadcast(this.kernelBroadcast());
  }

  /** Record the end of a run, then tell the clients. A replay repeats `finished`. */
  private reportFinished(run: StartedRun, status: RunStatus, reads: readonly string[], oldImports: readonly string[] = []): void {
    const pinError = status === "ok" ? run.pinError : undefined;
    this.record(run, () => this.runs.finish(run.seq, status, this.now() - run.startedAt));
    if (status !== "ok") this.recordPin(run, { status: "pending" });
    else this.recordPin(run, pinError === undefined ? { status: "written" } : { status: "failed", message: pinError });
    this.noteLoss(run); // SQLite can go on writing to a deleted file
    const { cellId, seq, unrecorded } = run;
    const old = oldImports.length === 0 ? {} : { oldImports: oldCode(oldImports.map((path) => relative(this.project, path))) };
    const notices = { ...(unrecorded === undefined ? {} : { unrecorded }), ...(pinError === undefined ? {} : { pinError }), ...old };
    run.finished = { type: "runFinished", cellId, seq, status, reads, ...notices };
    this.broadcast(run.finished);
    this.updatePins();
  }

  private finish(run: StartedRun, status: RunStatus, done?: DoneMessage): void {
    const { reads = [], writes = [], imports = [], old_imports: oldImports = [] } = done ?? {};
    const used = [...reads, ...imports];
    this.active = null;
    const cell = this.find(run.cellId);
    if (cell !== undefined) this.readsOf.set(run.cellId, used); // nothing would remove a scratch entry's
    // An input change stamped before this run started is answered by it.
    if (cell?.inputsChangedAt !== undefined && cell.inputsChangedAt < run.seq) delete cell.inputsChangedAt;
    this.watchInputs();
    // The run's own writes leave its cell fresh. The watch may report them late, so the cells that read them are marked now.
    for (const path of this.inputs.wrote(writes)) this.inputChanged(path, run.cellId);
    // The rest of what the run used goes by the watch and by its time, as the watch left this cell to its end.
    const changed = (path: string): boolean => run.changedInputs.has(path) || writtenSince(path, run.since);
    if (cell !== undefined) for (const path of used) if (!writes.includes(path) && changed(path)) this.inputChanged(path);
    // The kernel keeps a module's code from its first import, so this run and every cell that imported it ran old code.
    for (const path of oldImports) this.inputChanged(path);
    this.reportFinished(run, status, reads, oldImports);
  }

  /** Watch the files that the cells' last runs read. */
  private watchInputs(): void {
    this.inputs.set(new Set(this.cells.flatMap(({ id }) => this.readsOf.get(id) ?? [])));
  }

  private async restart(): Promise<void> {
    if (this.restarting) return;
    this.restarting = true;
    // A stopped kernel's queue is what starts it.
    if (this.kernelState !== "stopped") this.dropQueued("The code was not run, because the kernel was restarted first. Run it again.");
    this.setKernelState("starting");
    const run = this.active;
    if (run !== null) this.finish(run, "interrupted"); // its done will never come
    this.kernelGone();
    const failure = await this.kernel
      .restart()
      .catch((err: Error) => `The kernel restart failed: ${sentence(err)} Fix this, then restart the kernel.`);
    this.restarting = false;
    if (failure !== undefined) {
      this.kernelMessage = withUnrecorded(failure, run);
      this.dropQueued(this.kernelMessage);
      this.setKernelState("dead");
      return;
    }
    this.kernelMessage = withUnrecorded("The kernel was restarted, so variables and imports from earlier runs are gone.", run);
    this.setKernelState("idle"); // tells clients the state was lost
    this.pump(); // runs requested during the restart
  }

  private onKernelExit(code: number | null, signal: NodeJS.Signals | null, error?: string): void {
    const died = error ?? "The kernel stopped unexpectedly, so in-memory state was lost. Restart the kernel to run cells again.";
    this.dropQueued(died);
    const run = this.active;
    if (run !== null) {
      this.output(run, {
        kind: "error",
        ename: "KernelDied",
        evalue: error ?? `The kernel stopped (${signal ?? `exit code ${code}`}) while this cell ran.`,
        traceback: [],
      });
      this.active = null;
      for (const path of run.changedInputs) this.inputChanged(path); // the end that would judge its cell never comes
      this.reportFinished(run, "error", []);
    }
    this.kernelGone();
    this.kernelMessage = withUnrecorded(died, run);
    this.setKernelState("dead");
  }

  /** Start the idle timeout over, or cancel it if the kernel isn't idle or the session closes. */
  private resetIdleTimer(): void {
    clearTimeout(this.idleTimer);
    const minutes = this.idleTimeoutMinutes;
    if (minutes === undefined || this.kernelState !== "idle" || this.closing.signal.aborted) return;
    this.idleTimer = setTimeout(() => this.stopIdleKernel(minutes), minutes * 60_000);
  }

  private stopIdleKernel(minutes: number): void {
    this.kernelGone();
    this.kernelMessage = `The kernel was stopped after ${minutes} min idle, so in-memory state was lost. Run the cells you need again to rebuild it.`;
    this.setKernelState("stopped");
    void this.kernel.stop();
  }

  /** Forget the variables of a kernel that is gone, answer what it was asked for them, and mark the outputs it made `order`. */
  private kernelGone(): void {
    for (const run of this.runOf.values()) delete run.vars;
    for (const { from, empty } of this.asked.values()) from.send(empty);
    this.asked.clear();
    this.kernelLostAt = this.clock;
    this.updateFreshness();
  }

  /** A watched input file changed: mark the cells that read it, never run them. The cell whose run may have changed it is judged at the run's end. */
  private inputChanged(path: string, by = this.active?.cellId): void {
    this.active?.changedInputs.add(path);
    let marked = false;
    for (const cell of this.cells) {
      if (cell.id !== by && this.readsOf.get(cell.id)?.includes(path)) {
        cell.inputsChangedAt = this.clock;
        marked = true;
      }
    }
    if (marked) this.updateFreshness();
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  /** Change a cell for a client. `storeLinks` links the versions. */
  private change(target: DocCell, cell: Cell): void {
    const was = target.cell;
    target.cell = cell;
    target.edit ??= { from: was, to: target.cell, at: 0, row: null };
    target.edit.to = target.cell;
    target.edit.at = this.now();
    this.unlinked.add(target.edit);
  }

  /** Link the versions of edited cells, so their output history follows them. What can't be stored stays for the next time. */
  private storeLinks(): void {
    if (this.unlinked.size === 0 || this.dbLost() !== undefined) return;
    try {
      // Waiting for a locked database blocks every notebook, and this runs on each keystroke.
      withoutWaiting(this.db, () => {
        for (const edit of this.unlinked) {
          this.storeLink(edit);
          this.unlinked.delete(edit);
        }
      });
    } catch (err) {
      console.error(`${this.path}: an edited cell was not linked to its earlier outputs: ${sentence(err as Error)}`);
    }
  }

  private storeLink(edit: Edit): void {
    if (isBlank(edit.from)) return;
    const oldHash = cellHash(edit.from);
    // An edit that is undone, or has emptied the cell, moves its row back to its start.
    const newHash = isBlank(edit.to) ? oldHash : cellHash(edit.to);
    if (edit.row === null && newHash === oldHash) return;
    edit.row = this.runs.link(edit.row, this.path, oldHash, newHash, edit.at);
  }

  /** Whether the kernel still holds what the cell's shown run left, so removing it changes what the cells below ran after. */
  private leftState({ id, cell }: DocCell): boolean {
    const run = this.runOf.get(id);
    return cell.kind === "code" && run !== undefined && run.seq > this.kernelLostAt;
  }

  /** Recompute freshness and broadcast the cells whose state changed. */
  private updateFreshness(): void {
    const states = computeFreshness(
      this.cells.map(({ id, cell, changedAt, orderedAt, inputsChangedAt }) => {
        const run = this.runOf.get(id);
        return {
          id,
          kind: cell.kind,
          hash: cellHash(cell),
          ...(run === undefined ? {} : { run }),
          ...(changedAt === undefined ? {} : { changedAt }),
          ...(orderedAt === undefined ? {} : { orderedAt }),
          ...(inputsChangedAt === undefined ? {} : { inputsChangedAt }),
        };
      }),
      this.kernelLostAt,
    );
    const changes: { cellId: CellId; state: Freshness }[] = [];
    const next = new Map<CellId, Freshness>();
    for (const [cellId, state] of states) {
      if (state !== "fresh") next.set(cellId, state);
      if ((this.freshness.get(cellId) ?? "fresh") !== state) changes.push({ cellId, state });
    }
    this.freshness = next;
    if (changes.length > 0) this.broadcast({ type: "freshness", cells: changes });
    this.updatePins();
  }

  /** Work out the states of the pins, and broadcast them if one changed. */
  private updatePins(): void {
    const pins = this.cells.flatMap(({ id, cell }): PinsBroadcast["cells"] => {
      const pin = pinOf(cell);
      if (pin === null) return [];
      const stale = this.freshness.get(id) === "stale";
      const last = this.pinTries.get(pinKey(this.project, pin.path));
      if (last === undefined && !stale) return [];
      // Not only the hash, as a copy of a notebook has cells of the same hash.
      const mine = last?.notebook === this.path && last.hash === cellHash(cell);
      const synced = !stale && mine && last.written;
      return [{ cellId: id, state: synced ? "synced" : "stale" }];
    });
    if (Bun.deepEquals(pins, this.pins)) return;
    this.pins = pins;
    this.broadcast({ type: "pins", cells: pins });
  }

  private setKernelState(state: KernelState): void {
    if (state === this.kernelState && state !== "dead") return;
    this.kernelState = state;
    this.resetIdleTimer();
    this.broadcast(this.kernelBroadcast());
  }

  private snapshot(): ServerBroadcast {
    const { path, version, env } = this;
    return { type: "snapshot", protocol: PROTOCOL_VERSION, path, cells: this.cells.map(view), version, ...(env === undefined ? {} : { env }) };
  }

  private kernelBroadcast(): ServerBroadcast {
    return this.kernelMessage === undefined
      ? { type: "kernel", state: this.kernelState }
      : { type: "kernel", state: this.kernelState, message: this.kernelMessage };
  }

  private broadcast(message: ServerBroadcast): void {
    for (const client of this.clients) client.send(message);
  }

  /** Take runs off the queue, all unless `drop` picks some, and tell the clients that asked for them why. */
  private dropQueued(message: string, drop: (run: QueuedRun) => boolean = () => true): void {
    const dropped = this.queue.filter(drop);
    const kept = this.queue.filter((run) => !drop(run));
    this.queue.splice(0, this.queue.length, ...kept);
    for (const { cellId } of dropped) this.removeScratch(cellId);
    for (const [from, runs] of Map.groupBy(dropped, (run) => run.from)) {
      if (from === undefined || !this.clients.has(from)) continue;
      from.send({ type: "rejected", op: { type: "run", cellIds: runs.map((run) => run.cellId) }, message });
    }
  }

  /** Take an entry off the Scratch list. Nothing happens if `id` is a cell's. */
  private removeScratch(id: CellId): void {
    if (!this.scratch.some((e) => e.id === id)) return;
    this.scratch = this.scratch.filter((e) => e.id !== id);
    this.broadcast({ type: "scratchRemoved", entryId: id });
  }

  private find(id: CellId): DocCell | undefined {
    return this.cells.find((c) => c.id === id);
  }

  /** The index a cell placed after `after` (null: the top) goes to. */
  private indexAfter(after: CellId | null): number {
    return after === null ? 0 : this.cells.findIndex((c) => c.id === after) + 1;
  }

  private newId(): CellId {
    return `c${this.nextId++}`;
  }

  /** A cell made here. No attrs: two cells with one `pin` would write the same file. */
  private newCell(kind: Cell["kind"], source: string): DocCell {
    return { id: this.newId(), cell: { kind, source, attrs: [], hasMarker: true }, changedAt: this.clock };
  }
}

/** What a client that only reads is sent of a notebook that has no session. */
export function withoutSession(path: string, text: string): ServerBroadcast[] {
  const cells = parse(text).cells.map((cell, i) => view({ id: `c${i + 1}`, cell }));
  return [{ type: "snapshot", protocol: PROTOCOL_VERSION, path, cells, version: 0 }, { type: "kernel", state: "stopped" }, { type: "joined" }];
}

function sentence(error: Error): string {
  return error.message.replace(/\.?$/, ".");
}

/** What a run that used the old code of these module files, named from the project folder, says to do. */
function oldCode(files: readonly string[]): string {
  const it = files.length === 1 ? "it" : "them";
  return `${files.join(", ")} changed after the kernel imported ${it}, so this run used the old code. Restart the kernel, then run the cell again.`;
}

/** Whether `rerun` is a re-run after an outside save of the cell and code that `run` asks for. */
function isRerunOf(rerun: QueuedRun, run: QueuedRun): boolean {
  return rerun.from === undefined && rerun.cellId === run.cellId && rerun.hash === run.hash;
}

/** Why the kernel stopped, and what SQLite lacks of the run that this ended. */
function withUnrecorded(message: string, run: StartedRun | null): string {
  return run?.unrecorded === undefined ? message : `${message} ${run.unrecorded}`;
}

function view({ id, cell }: DocCell): CellView {
  return { id, kind: cell.kind, source: cell.source, attrs: cell.attrs, ...(cell.title === undefined ? {} : { title: cell.title }) };
}
