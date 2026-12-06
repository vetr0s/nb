import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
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

/** Long enough for the watcher to fire and settle. */
const settle = (): Promise<void> => Bun.sleep(300);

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

  test("the watcher reports another program's write", async () => {
    const { path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    writeFileSync(path, "# %%\ntheirs = 1\n");
    await settle();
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
    await settle();
    writeFileSync(path, "two\n");
    await settle();
    expect(changes).toEqual(["one\n", "two\n"]);
  });

  test("a burst of writes is reported once, with the final text", async () => {
    const { path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    for (let i = 0; i < 5; i++) writeFileSync(path, `v${i}\n`);
    await settle();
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
