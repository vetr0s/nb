// The notebook file on disk. Saves are atomic: write a temp file next to it,
// then rename it over the original, so an editor or `git` never sees half a
// notebook. The watcher reports changes made by other programs and ignores
// the server's own writes, recognized by content hash (docs/brief.md, "Cell
// identity and external edits"). Follow mode (a later item) reacts to them.
import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { chmod, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Editors often save in several steps; changes this close together are reported once. */
const SETTLE_MS = 50;

export function textHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export class NotebookFile {
  /** Hash of the content last written by this server or last reported. */
  private knownHash: string | null = null;
  private watcher: FSWatcher | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly path: string) {}

  /** Read the file, and remember its content as known (not a change). */
  async read(): Promise<string> {
    const text = await readFile(this.path, "utf8");
    this.knownHash = textHash(text);
    return text;
  }

  /** Write atomically. The watcher won't report this write. */
  async save(text: string): Promise<void> {
    const temp = join(dirname(this.path), `.${basename(this.path)}.nb-${randomUUID()}.tmp`);
    // Set before the rename, so a watch event racing the write already sees it as ours.
    this.knownHash = textHash(text);
    try {
      await writeFile(temp, text, "utf8");
      const mode = await currentMode(this.path);
      if (mode !== null) await chmod(temp, mode); // keep the file's permissions
      await rename(temp, this.path);
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
  }

  /**
   * Call `onChange` with the new text whenever another program changes the
   * file. Watches the folder, since an atomic save by an editor replaces the
   * file (a new inode) and a watch on the old file would go quiet.
   */
  watch(onChange: (text: string) => void): void {
    this.close();
    const name = basename(this.path);
    this.watcher = watch(dirname(this.path), (_event, file) => {
      if (file !== null && file.toString() !== name) return;
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.check(onChange);
      }, SETTLE_MS);
    });
  }

  close(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private async check(onChange: (text: string) => void): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch {
      return; // deleted or mid-replace; a later event brings the new file
    }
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
