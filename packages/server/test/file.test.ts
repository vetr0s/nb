import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotebookFile } from "../src/session/file.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(initial = "# %%\nx = 1\n"): { dir: string; path: string; file: NotebookFile; changes: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "nb-file-"));
  const path = join(dir, "demo.nb.py");
  writeFileSync(path, initial);
  const file = new NotebookFile(path);
  const changes: string[] = [];
  cleanups.push(() => {
    file.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, path, file, changes };
}

/** Long enough for the watcher to fire and settle, for tests that expect no report. */
const settle = (): Promise<void> => Bun.sleep(300);

/** Wait until `count` changes were reported. macOS can take over a second. */
async function reported(changes: readonly string[], count: number): Promise<void> {
  const deadline = performance.now() + 4000;
  while (changes.length < count && performance.now() < deadline) await Bun.sleep(5);
}

describe("NotebookFile", () => {
  test("save writes the whole text and leaves no temp file", async () => {
    const { dir, path, file } = setup();
    await file.save("# %%\ny = 2\n");
    expect(readFileSync(path, "utf8")).toBe("# %%\ny = 2\n");
    expect(readdirSync(dir)).toEqual(["demo.nb.py"]);
  });

  test("save replaces the file by rename and keeps its permissions", async () => {
    const { path, file } = setup();
    chmodSync(path, 0o640);
    const before = statSync(path).ino;
    await file.save("new\n");
    expect(statSync(path).ino).not.toBe(before); // a new file, swapped in whole
    expect(statSync(path).mode & 0o777).toBe(0o640);
  });

  test("the watcher ignores the server's own saves", async () => {
    const { file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    await file.save("# %%\nmine = 1\n");
    await settle();
    expect(changes).toEqual([]);
  });

  test("fast back-to-back saves are never reported as outside edits", async () => {
    const { path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    for (let i = 0; i < 30; i++) {
      void file.save(`v${i}\n`);
      await Bun.sleep(i % 4 === 0 ? 0 : (i * 7) % 60);
    }
    await file.save("last\n");
    await settle();
    expect(changes).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("last\n");
  });

  test("an outside write after our saves is still reported", async () => {
    const { path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    for (let i = 0; i < 5; i++) await file.save(`v${i}\n`);
    writeFileSync(path, "theirs\n");
    await reported(changes, 1);
    expect(changes).toEqual(["theirs\n"]);
  });

  test("a failed save keeps the old known content", async () => {
    const { path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    // Make this file's own save fail: a rename can't replace a non-empty folder.
    rmSync(path);
    mkdirSync(path);
    writeFileSync(join(path, "inside"), "x");
    await expect(file.save("failed\n")).rejects.toThrow();
    rmSync(path, { recursive: true });
    // The text that never got saved, written by someone else, is a real change.
    writeFileSync(path, "failed\n");
    await reported(changes, 1);
    expect(changes).toEqual(["failed\n"]);
  });

  test("the watcher reports another program's write", async () => {
    const { path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    writeFileSync(path, "# %%\ntheirs = 1\n");
    await reported(changes, 1);
    expect(changes).toEqual(["# %%\ntheirs = 1\n"]);
  });

  test("a write with the same content as the last save is ignored", async () => {
    const { path, file, changes } = setup();
    file.watch((text) => changes.push(text));
    await file.save("same\n");
    writeFileSync(path, "same\n"); // e.g. an editor re-saving what it loaded
    await settle();
    expect(changes).toEqual([]);
  });

  test("an editor's atomic replace is seen, and watching continues after it", async () => {
    const { dir, path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    writeFileSync(join(dir, "edit.tmp"), "one\n");
    renameSync(join(dir, "edit.tmp"), path);
    await reported(changes, 1);
    writeFileSync(path, "two\n");
    await reported(changes, 2);
    expect(changes).toEqual(["one\n", "two\n"]);
  });

  test("a burst of writes is reported once, with the final text", async () => {
    const { path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    for (let i = 0; i < 5; i++) writeFileSync(path, `v${i}\n`);
    await reported(changes, 1);
    expect(changes).toEqual(["v4\n"]);
  });

  test("other files in the folder are ignored, and close stops reporting", async () => {
    const { dir, path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    writeFileSync(join(dir, "other.py"), "x\n");
    await settle();
    file.close();
    writeFileSync(path, "after close\n");
    await settle();
    expect(changes).toEqual([]);
  });
});
