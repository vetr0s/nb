// The notebook file on disk. Saves are atomic: write a temp file next to it,
// then rename it over the original, so an editor or `git` never sees half a
// notebook. The watcher reports changes made by other programs and ignores
// the server's own writes, recognized by content hash (docs/brief.md, "Cell
// identity and external edits"). `Session.follow` reacts to them.
import { createHash, randomUUID } from "node:crypto";
import { unwatchFile, watch, watchFile, type FSWatcher } from "node:fs";
import { chmod, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Editors often save in several steps; changes this close together are reported once. */
const SETTLE_MS = 50;
/** How often the file itself is checked, for changes the folder watch missed. */
const POLL_MS = 1000;

export function textHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export class NotebookFile {
  /** Hash of what is on disk as far as we know: our last completed save, or the last report. */
  private knownHash: string | null = null;
  private watcher: FSWatcher | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private onChange: ((text: string) => void) | null = null;
  /** Saves run one after another, so the file and knownHash always agree. */
  private saves: Promise<void> = Promise.resolve();
  /** True while a save runs; a check made then waits for it to finish. */
  private saving = false;
  /** Bumped by every save, so a check whose read overlapped one is redone. */
  private generation = 0;
  private recheck = false;

  constructor(readonly path: string) {}

  /** Read the file, and remember its content as known (not a change). */
  async read(): Promise<string> {
    const text = await readFile(this.path, "utf8");
    this.knownHash = textHash(text);
    return text;
  }

  /**
   * Write atomically. The watcher won't report this write: no check runs
   * while a save is in progress, and a check whose read overlapped a save
   * is redone once saving stops.
   */
  save(text: string): Promise<void> {
    const run = this.saves.then(() => this.write(text));
    this.saves = run.catch(() => {}); // a failed save doesn't block the next
    return run;
  }

  private async write(text: string): Promise<void> {
    const temp = join(dirname(this.path), `.${basename(this.path)}.nb-${randomUUID()}.tmp`);
    this.saving = true;
    this.generation += 1;
    try {
      await writeFile(temp, text, "utf8");
      const mode = await currentMode(this.path);
      if (mode !== null) await chmod(temp, mode); // keep the file's permissions
      await rename(temp, this.path);
      this.knownHash = textHash(text); // only once it is really on disk
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    } finally {
      this.saving = false;
      if (this.recheck) {
        this.recheck = false;
        void this.check();
      }
    }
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
    });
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

  private async check(): Promise<void> {
    if (this.saving) {
      this.recheck = true;
      return;
    }
    const generation = this.generation;
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch {
      return; // deleted or mid-replace; a later event brings the new file
    }
    if (this.saving || generation !== this.generation) {
      // A save ran while we read: what we read may be our own older write.
      if (this.saving) this.recheck = true;
      else void this.check();
      return;
    }
    const onChange = this.onChange;
    if (onChange === null) return;
    const hash = textHash(text);
    if (hash === this.knownHash) return; // our own write, or no real change
    this.knownHash = hash;
    onChange(text);
  }
}

async function currentMode(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mode & 0o7777;
  } catch {
    return null; // a new file gets the default mode
  }
}
