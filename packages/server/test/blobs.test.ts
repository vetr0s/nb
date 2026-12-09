import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BlobStore, blobDir, hashBytes, isBlobHash } from "../src/blobs/store.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function store(): BlobStore {
  const project = mkdtempSync(join(tmpdir(), "nb-blobs-"));
  dirs.push(project);
  return new BlobStore(blobDir(project));
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("BlobStore", () => {
  test("blobs live in .nb/blobs, named by the sha256 of their bytes", async () => {
    const blobs = store();
    expect(blobs.dir.endsWith(join(".nb", "blobs"))).toBe(true);
    const hash = await blobs.put(bytes("abc"));
    expect(hash).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(readdirSync(blobs.dir)).toEqual([hash]);
  });

  test("a missing .nb is created for its owner only", async () => {
    const blobs = store();
    const nb = dirname(blobs.dir);
    chmodSync(dirname(nb), 0o755);
    const umask = process.umask(0o022); // a stricter one would hide the problem
    try {
      await blobs.put(bytes("private"));
    } finally {
      process.umask(umask);
    }
    expect((statSync(nb).mode & 0o777).toString(8)).toBe("700");
  });

  test("writes and reads back the same bytes", async () => {
    const blobs = store();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255, 10, 13]);
    const hash = await blobs.put(png);
    expect(await blobs.get(hash)).toEqual(png);
    expect(await blobs.has(hash)).toBe(true);
  });

  test("the same content is stored once", async () => {
    const blobs = store();
    const hashes = await Promise.all(Array.from({ length: 10 }, () => blobs.put(bytes("same"))));
    expect(new Set(hashes).size).toBe(1);
    expect(await blobs.put(bytes("same"))).toBe(hashes[0] ?? "");
    expect(readdirSync(blobs.dir)).toEqual([hashes[0] ?? ""]); // no temp files left
  });

  test("an empty blob is a blob", async () => {
    const blobs = store();
    const hash = await blobs.put(new Uint8Array());
    expect(await blobs.get(hash)).toEqual(new Uint8Array());
  });

  test("a missing blob reads as null", async () => {
    const blobs = store();
    const hash = hashBytes(bytes("never stored"));
    expect(await blobs.get(hash)).toBeNull();
    expect(await blobs.has(hash)).toBe(false);
  });

  test("a blob is missing when the project is a file, not a folder", async () => {
    const blobs = new BlobStore(blobDir(import.meta.path));
    const hash = hashBytes(bytes("never stored"));
    expect(await blobs.get(hash)).toBeNull();
    expect(await blobs.has(hash)).toBe(false);
  });

  test("a malformed hash never becomes a path", async () => {
    const blobs = store();
    for (const bad of ["../../etc/passwd", "", "ABC", "a".repeat(63), `${"a".repeat(64)}/x`, "A".repeat(64)]) {
      expect(isBlobHash(bad)).toBe(false);
      expect(() => blobs.path(bad)).toThrow(/is not a blob hash/);
      await expect(blobs.get(bad)).rejects.toThrow(/is not a blob hash/);
    }
  });

  test("reads blobs the kernel wrote, under the hash the kernel returned", async () => {
    // Uses the kernel's own BlobStore, so a change to its layout fails here.
    const blobs = store();
    const kernelDir = join(import.meta.dir, "../../../kernel");
    const python = Bun.spawnSync([
      "python3",
      "-c",
      "import sys\nsys.path.insert(0, sys.argv[1])\nfrom kernel import BlobStore\nprint(BlobStore(sys.argv[2]).put(b'kernel bytes'))",
      kernelDir,
      blobs.dir,
    ]);
    expect(python.stderr.toString()).toBe("");
    const hash = python.stdout.toString().trim();
    expect(hash).toBe(hashBytes(bytes("kernel bytes")));
    expect(await blobs.get(hash)).toEqual(bytes("kernel bytes"));
  });

  test("has() reports a failure other than a missing file instead of hiding it", async () => {
    const blobs = store();
    const hash = await blobs.put(bytes("locked"));
    chmodSync(blobs.dir, 0o000);
    try {
      if (process.getuid?.() === 0) return; // root ignores permissions
      await expect(blobs.has(hash)).rejects.toThrow();
    } finally {
      chmodSync(blobs.dir, 0o755);
    }
  });
});
