// The notebook file on disk. Saves are atomic and durable: write and sync a
// temp file next to it, rename it over the original, then sync the folder, so
// an editor or `git` never sees half a notebook and a power cut loses none.
// The watcher reports changes made by other programs and ignores the server's
// own writes, recognized by content hash (docs/brief.md, "Cell identity and
// external edits"). `Session.follow` reacts to them.
//
// A save never replaces text the session hasn't seen: just before the rename
// it compares the file with what was last read, saved or reported, and gives
// up if they differ (#89). No system call compares and renames in one step, so
// a write that lands between the two is still lost.
//
// Once renamed, the text is in the file, so the save counts even if the folder
// sync then fails. `syncError` holds that failure, for the session to report.
import { createHash, randomUUID } from "node:crypto";
import { unwatchFile, watch, watchFile, type FSWatcher, type Stats } from "node:fs";
import { open, readFile, realpath, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Editors often save in several steps; changes this close together are reported once. */
const SETTLE_MS = 50;
/** How often the file itself is checked, for changes the folder watch missed. */
const POLL_MS = 1000;
/** What syncing a folder fails with on a mount that doesn't support it. */
const SYNC_UNSUPPORTED: ReadonlySet<string | undefined> = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

export function textHash(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

export class NotebookFile {
  /** Hash of what is on disk as far as we know: our last completed save, or the last report. */
  private knownHash: string | null = null;
  /** Why the last completed save might not survive a power cut: the folder sync after it failed. */
  syncError: Error | null = null;
  private watcher: FSWatcher | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private onChange: ((text: string) => void) | null = null;
  /** Saves run one after another, so the file and knownHash always agree. */
  private saves: Promise<unknown> = Promise.resolve();
  /** Saves requested and not finished; a check made then waits for them. */
  private saving = 0;
  /** Bumped by every save, so a check whose read overlapped one is redone. */
  private generation = 0;
  /** The check in progress, if any. Only one runs, so reports come in order (#88). */
  private checking: Promise<void> | null = null;
  private recheck = false;

  constructor(readonly path: string) {}

  /** Read the file, and remember its content as known (not a change). */
  async read(): Promise<string> {
    const bytes = await readFile(this.path);
    const text = decode(bytes);
    this.knownHash = textHash(bytes);
    return text;
  }

  /**
   * Write atomically. The watcher won't report this write: no check runs
   * while a save is in progress, and a check whose read overlapped a save
   * is redone once saving stops. False when another program changed the file
   * first: nothing is written, and the change has been reported. Throws when
   * the file can't be written, or now holds something that isn't text.
   */
  async save(text: string): Promise<boolean> {
    this.saving += 1;
    this.generation += 1;
    const run = this.saves.then(() => this.write(text)).finally(() => {
      this.saving -= 1;
      if (this.saving === 0 && this.recheck) void this.check();
    });
    this.saves = run.catch(() => {}); // a failed save doesn't block the next
    if (await run) return true;
    await Bun.sleep(SETTLE_MS); // the other program may still be writing
    const bytes = await readFile(this.path).catch(ifMissing(null));
    if (bytes !== null) decode(bytes);
    await this.check();
    return false;
  }

  private async write(text: string): Promise<boolean> {
    const target = await realpath(this.path).catch(ifMissing(this.path)); // keep a symlink
    const temp = join(dirname(target), `.${basename(target)}.nb-${randomUUID()}.tmp`);
    const old = await stat(target).catch(ifMissing(null));
    try {
      const handle = await open(temp, "wx", old === null ? 0o666 : 0o600); // others may not read a private notebook here
      try {
        await handle.writeFile(text, "utf8");
        const now = await stat(target).catch(ifMissing(old)); // it may have changed during the write
        if (now !== null) await copyAccess(now, handle);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const bytes = await readFile(target).catch(ifMissing(null)); // a deleted file is written back
      if (bytes !== null && this.knownHash !== null && textHash(bytes) !== this.knownHash) return false;
      await rename(temp, target);
      this.knownHash = textHash(text); // only once it is really on disk
    } finally {
      await rm(temp, { force: true });
    }
    this.syncError = await syncFolder(dirname(target));
    return true;
  }

  /**
   * Call `onChange` with the new text whenever another program changes the
   * file. Watches the folder, since an atomic save by an editor replaces the
   * file (a new inode) and a watch on the old file would go quiet. macOS can
   * drop events made just after a watch starts, so the file is also checked
   * once now and polled. Call `read` first: what it saw is not a change.
   */
  watch(onChange: (text: string) => void): void {
    this.close();
    this.onChange = onChange;
    const name = basename(this.path);
    this.watcher = watch(dirname(this.path), (_event, file) => {
      if (file === null || file.toString() === name) this.changed();
    }).on("error", this.changed); // Linux may fail it once the folder is deleted, and the poll goes on
    watchFile(this.path, { interval: POLL_MS }, this.changed);
    this.changed();
  }

  /** Check the file once it has been quiet for SETTLE_MS. */
  private readonly changed = (): void => {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.check();
    }, SETTLE_MS);
  };

  close(): void {
    this.watcher?.close();
    this.watcher = null;
    unwatchFile(this.path, this.changed);
    this.onChange = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Report an outside change. Asked for during a check or a save, it runs once that ends. */
  async check(): Promise<void> {
    this.recheck = true;
    if (this.saving === 0) this.checking ??= this.runChecks();
    await this.checking;
  }

  private async runChecks(): Promise<void> {
    try {
      while (this.recheck && this.saving === 0) {
        this.recheck = false;
        await this.checkOnce();
      }
    } finally {
      this.checking = null;
    }
  }

  private async checkOnce(): Promise<void> {
    const generation = this.generation;
    let bytes: Uint8Array;
    let text: string;
    try {
      bytes = await readFile(this.path);
      text = decode(bytes);
    } catch {
      return; // deleted, mid-replace or not text; a later event brings the new file
    }
    if (generation !== this.generation) {
      this.recheck = true; // a save began while we read: this may be our own older write
      return;
    }
    const onChange = this.onChange;
    if (onChange === null) return;
    const hash = textHash(bytes);
    if (hash === this.knownHash) return; // our own write, or no real change
    this.knownHash = hash;
    onChange(text);
  }
}

/** Give the temp file the notebook's group, then its permissions: the other order opens it to the wrong group. */
async function copyAccess(from: Stats, temp: FileHandle): Promise<void> {
  let mode = from.mode & 0o7777;
  if ((await temp.stat()).gid !== from.gid) {
    try {
      await temp.chown(-1, from.gid); // -1 leaves the owner as it is
    } catch {
      // Not ours to set. The group it has instead gets only what others have too, and no setgid.
      mode &= 0o5707 | ((mode & 0o007) << 3);
    }
  }
  await temp.chmod(mode);
}

/** Make a rename in the folder durable. Returns why it failed, or null: also when the mount can't sync folders. */
async function syncFolder(path: string): Promise<Error | null> {
  try {
    const folder = await open(path, "r");
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
    return null;
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    return SYNC_UNSUPPORTED.has(error.code) ? null : error;
  }
}

/** Strict, so saving never replaces bytes that didn't survive decoding. Keeps a byte order mark. */
export function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("the file is not UTF-8 text");
  }
}

/** For `.catch`: `value` when the file doesn't exist. Any other error is thrown on. */
function ifMissing<T>(value: T): (err: NodeJS.ErrnoException) => T {
  return (err) => {
    if (err.code === "ENOENT") return value;
    throw err;
  };
}
