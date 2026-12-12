import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlobStore, blobDir, isBlobHash } from "../src/blobs/store.ts";

const ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"; // the sha256 of "abc"

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function store(): BlobStore {
  const project = mkdtempSync(join(tmpdir(), "nb-blobs-"));
  dirs.push(project);
  return new BlobStore(blobDir(project));
}

describe("BlobStore", () => {
  test("finds blobs the kernel wrote, in .nb/blobs under the hash the kernel returned", async () => {
    // Uses the kernel's own BlobStore, so a change to its layout fails here.
    const blobs = store();
    expect(blobs.dir).toEndWith(join(".nb", "blobs"));
    expect(await blobs.has(ABC)).toBe(false);
    const kernelDir = join(import.meta.dir, "../../../kernel");
    const python = Bun.spawnSync([
      "python3",
      "-c",
      "import sys\nsys.path.insert(0, sys.argv[1])\nfrom kernel import BlobStore\nprint(BlobStore(sys.argv[2]).put(b'abc'))",
      kernelDir,
      blobs.dir,
    ]);
    expect(python.stderr.toString()).toBe("");
    expect(python.stdout.toString().trim()).toBe(ABC);
    expect(await blobs.has(ABC)).toBe(true);
    expect(readFileSync(blobs.path(ABC), "utf8")).toBe("abc");
    expect(readdirSync(blobs.dir)).toEqual([ABC]); // no temp files left
  });

  test("a blob is missing when the project is a file, not a folder", async () => {
    expect(await new BlobStore(blobDir(import.meta.path)).has(ABC)).toBe(false);
  });

  test("a malformed hash never becomes a path", async () => {
    const blobs = store();
    for (const bad of ["../../etc/passwd", "", "ABC", "a".repeat(63), `${"a".repeat(64)}/x`, "A".repeat(64)]) {
      expect(isBlobHash(bad)).toBe(false);
      expect(() => blobs.path(bad)).toThrow(/is not a blob hash/);
      await expect(blobs.has(bad)).rejects.toThrow(/is not a blob hash/);
    }
  });

  // Root ignores permissions, so it can't make the failure.
  test.skipIf(process.getuid?.() === 0)("has() reports a failure other than a missing file instead of hiding it", async () => {
    const blobs = store();
    mkdirSync(blobs.dir, { recursive: true });
    writeFileSync(blobs.path(ABC), "abc");
    chmodSync(blobs.dir, 0o000);
    try {
      await expect(blobs.has(ABC)).rejects.toThrow();
    } finally {
      chmodSync(blobs.dir, 0o755);
    }
  });
});
