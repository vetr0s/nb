// Content-addressed blob files: `.nb/blobs/<sha256>`, the bytes of binary (and
// very large text) outputs. The kernel writes them (kernel/kernel.py, BlobStore).
// The server reads them, and deletes unused ones when asked to (`nb gc`). Messages
// and the database carry only the hash.
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";

/** Hex sha256 of a blob's bytes. */
export type BlobHash = string;

const HASH_RE = /^[0-9a-f]{64}$/;

/** A younger file may still be written, or hold an output that the server has yet to record. */
const COLLECT_AFTER_MS = 10 * 60_000;

/** The blob folder of a project. */
export function blobDir(projectDir: string): string {
  return join(projectDir, ".nb", "blobs");
}

/** True for a well-formed hash. Anything else must never become a path. */
export function isBlobHash(value: string): value is BlobHash {
  return HASH_RE.test(value);
}

export class BlobStore {
  constructor(readonly dir: string) {}

  /** False only when the file is missing; any other failure (permissions, I/O) is thrown. */
  async has(hash: BlobHash): Promise<boolean> {
    try {
      await stat(this.path(hash));
      return true;
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  /** The file a blob lives in. Throws for a malformed hash, so it can't escape the folder. */
  path(hash: BlobHash): string {
    if (!isBlobHash(hash)) {
      throw new Error(`"${hash}" is not a blob hash. Expected 64 lowercase hex characters (a sha256).`);
    }
    return join(this.dir, hash);
  }

  /** Delete the blobs that aren't in `used`, and temporary files of kernels that crashed. Returns how many files. */
  collect(used: ReadonlySet<BlobHash>): number {
    if (!existsSync(this.dir)) return 0;
    let removed = 0;
    for (const name of readdirSync(this.dir)) {
      if (!name.startsWith(".tmp-") && (!isBlobHash(name) || used.has(name))) continue;
      const path = join(this.dir, name);
      // Checked last: a kernel touches a blob that it shows again, and renames its temporary files.
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (file === undefined || file.mtimeMs >= Date.now() - COLLECT_AFTER_MS) continue;
      rmSync(path);
      removed += 1;
    }
    return removed;
  }
}

/** ENOTDIR: a parent of the path is a file, so nothing can be stored under it. */
export function isMissing(err: unknown): boolean {
  const { code } = err as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR";
}
