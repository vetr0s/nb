// Watches the files cells read (`done.reads`), so a change to one can mark
// the cells that depend on it stale. It never runs anything (core rule 6).
// Each folder is watched once, not each file: a program that saves by
// writing a new file and renaming it would silence a watch on the old file.
// Folders are watched by real path, and a link also where it leads. A file link
// pointed elsewhere is followed once its watch reports it. A folder that was
// replaced, or that a folder link no longer leads to, is swapped by the next
// `check`, which each run starts with. A write that a run reports is told back
// to it by `wrote`, and not to `onChange`.
import { realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";

/** Changes this close together are reported once. */
const SETTLE_MS = 50;

/**
 * Folders that hold system files, caches and config, never a notebook's
 * data: a library reading fonts or settings at draw time must not mark cells
 * stale (#61).
 */
const IGNORED_PREFIXES = [
  // Not /opt or all of /var: projects live there (and macOS temp is /var/folders).
  "/usr/",
  "/etc/",
  "/var/cache/",
  "/var/lib/",
  "/proc/",
  "/sys/",
  "/dev/",
  "/System/",
  "/Library/",
  ...[".cache", ".config", ".local", ".matplotlib", "Library"].map((d) => join(homedir(), d) + sep),
];

export function isWatchable(path: string): boolean {
  return !IGNORED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/** Whether a watchable file was written after `since`, a `Date.now()`. A file dated later than now has a wrong clock. */
export function writtenSince(path: string, since: number): boolean {
  if (!isWatchable(path)) return false;
  try {
    const written = Math.floor(statSync(path).mtimeMs); // whole ms, as `since` is, so a write before the start never counts
    return written > since && written <= Date.now();
  } catch {
    return false; // deleted since: the watch reports a file that comes back
  }
}

interface Folder {
  watcher: FSWatcher | null;
  /** What `idOf` gave when the watch started. */
  id: string;
  /** The watched paths that each name in the folder stands for. */
  names: Map<string, Set<string>>;
}

export class InputWatcher {
  private readonly folders = new Map<string, Folder>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** What `lookOf` last gave for each watched file. */
  private readonly looks = new Map<string, string>();
  private closed = false;

  constructor(private readonly onChange: (path: string) => void) {}

  /** Watch exactly these paths (absolute). Ignored folders are skipped. */
  set(paths: ReadonlySet<string>): void {
    if (this.closed) return; // a run can end after its session stopped watching
    for (const path of this.looks.keys()) if (!paths.has(path)) this.looks.delete(path);
    for (const path of paths) if (isWatchable(path) && !this.looks.has(path)) this.looks.set(path, lookOf(path));
    this.watchFolders();
  }

  /** Report now what the watch would report late: a run must not be blamed for a change made before it. */
  check(): void {
    this.watchFolders();
    for (const path of this.looks.keys()) this.look(path);
  }

  /** A run wrote these files and says so. Returns the watched ones it changed that the watch has not reported, which it now never will. */
  wrote(paths: readonly string[]): string[] {
    return paths.filter((path) => this.seen(path));
  }

  close(): void {
    this.closed = true;
    for (const { watcher } of this.folders.values()) watcher?.close();
    this.folders.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.looks.clear();
  }

  /** Watch the real folders of the watched files. One that was replaced, or that a folder link no longer leads to, is watched anew. */
  private watchFolders(): void {
    const wanted = new Map<string, Map<string, Set<string>>>();
    for (const path of this.looks.keys()) {
      for (const real of realPaths(path)) {
        const names = wanted.get(dirname(real)) ?? new Map<string, Set<string>>();
        names.set(basename(real), (names.get(basename(real)) ?? new Set<string>()).add(path));
        wanted.set(dirname(real), names);
      }
    }
    for (const [folder, entry] of this.folders) {
      if (!wanted.has(folder)) {
        entry.watcher?.close();
        this.folders.delete(folder);
      }
    }
    for (const [folder, names] of wanted) {
      const entry = this.folders.get(folder);
      if (entry === undefined || entry.id !== idOf(folder)) this.arm(folder, names);
      else entry.names = names;
    }
  }

  /** Start a folder's watch, or start it over. macOS drops events made just after, so its files are looked at once it has settled. */
  private arm(folder: string, names: Map<string, Set<string>>): void {
    this.folders.get(folder)?.watcher?.close();
    const entry: Folder = { watcher: null, id: idOf(folder), names };
    // Gone, unreadable, or failed later as Linux's may once the folder is deleted: the next `check` arms it again.
    const unwatched = (): void => {
      entry.watcher?.close();
      entry.watcher = null;
      entry.id = MISSING;
    };
    try {
      entry.watcher = watch(folder, (_event, file) => {
        for (const path of entry.names.get(file?.toString() ?? "") ?? []) this.changed(path);
      }).on("error", unwatched);
    } catch {
      unwatched();
    }
    this.folders.set(folder, entry);
    for (const paths of names.values()) for (const path of paths) this.changed(path);
  }

  private changed(path: string): void {
    const pending = this.timers.get(path);
    if (pending !== undefined) clearTimeout(pending);
    this.timers.set(
      path,
      setTimeout(() => {
        this.timers.delete(path);
        if (this.relinked(path)) this.watchFolders(); // so a change where a link now leads is seen with no run
        this.look(path);
      }, SETTLE_MS),
    );
  }

  /** Whether a watched file leads somewhere its folders' watches don't map to it, as a link pointed elsewhere does. */
  private relinked(path: string): boolean {
    return [...realPaths(path)].some((real) => this.folders.get(dirname(real))?.names.get(basename(real))?.has(path) !== true);
  }

  /** Report a watched file if it changed since the last look. */
  private look(path: string): void {
    if (this.seen(path)) this.onChange(path);
  }

  /** Look at a watched file again. True if it changed since the last look. */
  private seen(path: string): boolean {
    const [before, now] = [this.looks.get(path), lookOf(path)];
    if (before === undefined || before === now) return false;
    this.looks.set(path, now);
    return true;
  }
}

/** The file in its folder's real path, and the file it leads to if it is a link. */
function realPaths(path: string): Set<string> {
  const inFolder = join(realOr(dirname(path)), basename(path));
  return new Set([inFolder, realOr(inFolder)]);
}

function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path; // missing for now
  }
}

const MISSING = "missing or unreadable";

/** Differs once the folder was replaced. */
function idOf(folder: string): string {
  try {
    const { dev, ino } = statSync(folder, { bigint: true });
    return `${dev} ${ino}`;
  } catch {
    return MISSING;
  }
}

/** Differs once the file was written, replaced or deleted. */
function lookOf(path: string): string {
  try {
    const { ino, size, mtimeNs } = statSync(path, { bigint: true });
    return `${ino} ${size} ${mtimeNs}`;
  } catch {
    return MISSING;
  }
}
