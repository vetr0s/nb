// Watches the files cells read (`done.reads`), so a change to one can mark
// the cells that depend on it stale. It never runs anything (core rule 6).
// Each folder is watched once, not each file: a program that saves by
// writing a new file and renaming it would silence a watch on the old file.
import { statSync, watch, type FSWatcher } from "node:fs";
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

export class InputWatcher {
  private readonly folders = new Map<string, { watcher: FSWatcher; names: Set<string> }>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** What `lookOf` last gave for each watched file. */
  private readonly looks = new Map<string, string>();

  constructor(private readonly onChange: (path: string) => void) {}

  /** Watch exactly these paths (absolute). Ignored folders are skipped. */
  set(paths: ReadonlySet<string>): void {
    for (const path of this.looks.keys()) if (!paths.has(path)) this.looks.delete(path);
    const wanted = new Map<string, Set<string>>();
    for (const path of paths) {
      if (!isWatchable(path)) continue;
      if (!this.looks.has(path)) this.looks.set(path, lookOf(path));
      const folder = dirname(path);
      const names = wanted.get(folder) ?? new Set<string>();
      names.add(basename(path));
      wanted.set(folder, names);
    }
    for (const [folder, entry] of this.folders) {
      if (!wanted.has(folder)) {
        entry.watcher.close();
        this.folders.delete(folder);
      }
    }
    for (const [folder, names] of wanted) {
      const existing = this.folders.get(folder);
      if (existing !== undefined) {
        existing.names.clear();
        for (const name of names) existing.names.add(name);
        continue;
      }
      try {
        const watcher = watch(folder, (_event, file) => {
          const name = file?.toString();
          if (name === undefined || !names.has(name)) return;
          this.changed(join(folder, name));
        });
        this.folders.set(folder, { watcher, names });
      } catch {
        // The folder is gone or unreadable: nothing there to watch.
      }
    }
  }

  /** Report now what the watch would report late: a run must not be blamed for a change made before it. */
  check(): void {
    for (const path of this.looks.keys()) this.look(path);
  }

  close(): void {
    for (const { watcher } of this.folders.values()) watcher.close();
    this.folders.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private changed(path: string): void {
    const pending = this.timers.get(path);
    if (pending !== undefined) clearTimeout(pending);
    this.timers.set(
      path,
      setTimeout(() => {
        this.timers.delete(path);
        this.look(path);
      }, SETTLE_MS),
    );
  }

  /** Report a watched file if it changed since the last look. */
  private look(path: string): void {
    const [before, now] = [this.looks.get(path), lookOf(path)];
    if (before === undefined || before === now) return;
    this.looks.set(path, now);
    this.onChange(path);
  }
}

/** Differs once the file was written, replaced or deleted. */
function lookOf(path: string): string {
  try {
    const { ino, size, mtimeNs } = statSync(path, { bigint: true });
    return `${ino} ${size} ${mtimeNs}`;
  } catch {
    return "missing or unreadable";
  }
}
