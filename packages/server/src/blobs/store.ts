// Content-addressed blob files: `.nb/blobs/<sha256>`, the bytes of binary (and
// very large text) outputs. The kernel writes them with the same layout
// (kernel/kernel.py, BlobStore); messages and the database carry only the
// hash. A blob is written once: the same bytes always map to the same file.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Hex sha256 of a blob's bytes. */
export type BlobHash = string;

const HASH_RE = /^[0-9a-f]{64}$/;

/** The blob folder of a project. */
export function blobDir(projectDir: string): string {
  return join(projectDir, ".nb", "blobs");
}

/** True for a well-formed hash. Anything else must never become a path. */
export function isBlobHash(value: string): value is BlobHash {
  return HASH_RE.test(value);
}

export function hashBytes(data: Uint8Array): BlobHash {
  return createHash("sha256").update(data).digest("hex");
}

export class BlobStore {
  constructor(readonly dir: string) {}

  /** Store bytes and return their hash. Bytes already stored are not written again. */
  async put(data: Uint8Array): Promise<BlobHash> {
    const hash = hashBytes(data);
    const target = this.path(hash);
    if (await exists(target)) return hash;
    await mkdir(this.dir, { recursive: true, mode: 0o700 }); // the mode of a new `.nb` too
    // Write a temp file, then rename it, so a reader never sees half a blob.
    const temp = join(this.dir, `.tmp-${hash}-${process.pid}-${crypto.randomUUID()}`);
    try {
      await writeFile(temp, data);
      await rename(temp, target);
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
    return hash;
  }

  /** The bytes of a blob, or null when it isn't stored. */
  async get(hash: BlobHash): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.path(hash)));
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  async has(hash: BlobHash): Promise<boolean> {
    return exists(this.path(hash));
  }

  /** The file a blob lives in. Throws for a malformed hash, so it can't escape the folder. */
  path(hash: BlobHash): string {
    if (!isBlobHash(hash)) {
      throw new Error(`"${hash}" is not a blob hash. Expected 64 lowercase hex characters (a sha256).`);
    }
    return join(this.dir, hash);
  }
}

/** False only when the file is missing; any other failure (permissions, I/O) is thrown, as in get(). */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

/** ENOTDIR: a parent of the path is a file, so nothing can be stored under it. */
export function isMissing(err: unknown): boolean {
  const { code } = err as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR";
}
