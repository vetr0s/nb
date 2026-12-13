import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotebookFile } from "../src/session/file.ts";
import { failChown, failFolderSync, onSync, onWriteFile } from "./fixtures/on-sync.ts";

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

/** A group of the current user that a new file in a `setup` folder doesn't get, if there is one. */
function findOtherGroup(): number | undefined {
  const dir = mkdtempSync(join(tmpdir(), "nb-file-"));
  try {
    writeFileSync(join(dir, "new"), "");
    const byDefault = statSync(join(dir, "new")).gid;
    return process.getgroups?.().find((gid) => gid !== byDefault);
  } finally {
    rmSync(dir, { recursive: true });
  }
}
const otherGroup = findOtherGroup();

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

  test.each(["600", "640", "644"])("save replaces the file by rename and keeps its permissions (%s)", async (mode) => {
    const { path, file } = setup();
    chmodSync(path, mode);
    const before = statSync(path).ino;
    await file.save("new\n");
    expect(statSync(path).ino).not.toBe(before); // a new file, swapped in whole
    expect((statSync(path).mode & 0o777).toString(8)).toBe(mode);
  });

  test.skipIf(otherGroup === undefined)("save keeps the file's group", async () => {
    const { path, file } = setup();
    chownSync(path, statSync(path).uid, otherGroup!);
    chmodSync(path, 0o640);
    const { uid } = statSync(path);
    expect(await file.save("new\n")).toBe(true);
    const saved = statSync(path);
    expect(readFileSync(path, "utf8")).toBe("new\n");
    expect([saved.uid, saved.gid, (saved.mode & 0o777).toString(8)]).toEqual([uid, otherGroup!, "640"]);
  });

  test.skipIf(otherGroup === undefined)("a chgrp made while the temp file is written is kept", async () => {
    const { dir, path, file } = setup();
    chmodSync(path, 0o640);
    const { uid } = statSync(path);
    cleanups.push(await onWriteFile(dir, () => chownSync(path, uid, otherGroup!)));
    expect(await file.save("new\n")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("new\n");
    expect(statSync(path).gid).toBe(otherGroup!);
  });

  test.each([
    ["640", "600"],
    ["644", "644"],
    ["664", "644"],
    ["604", "604"],
  ])("if the group can't be kept, the new one gets no more than others (%s to %s)", async (mode, expected) => {
    const { dir, path, file } = setup();
    chmodSync(path, mode);
    cleanups.push(await failChown(dir));
    expect(await file.save("new\n")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("new\n");
    expect((statSync(path).mode & 0o777).toString(8)).toBe(expected);
  });

  test("the temp file gets its group before the group gets any permissions", async () => {
    const { dir, path, file } = setup();
    chmodSync(path, 0o640);
    const modes: string[] = [];
    cleanups.push(await failChown(dir, ({ fd }) => modes.push((fstatSync(fd).mode & 0o777).toString(8))));
    expect(await file.save("new\n")).toBe(true);
    expect(modes).toEqual(["600"]);
  });

  test("the temp file of a private notebook is never open to group or others", async () => {
    const umask = process.umask(0o022); // a stricter one would hide the problem
    cleanups.push(() => void process.umask(umask));
    const { dir, path, file } = setup();
    chmodSync(path, 0o600);
    let saved = false;
    const save = file.save("x".repeat(64 * 1024 * 1024)).finally(() => (saved = true)); // slow enough to watch
    const modes = new Set<string>();
    while (!saved) {
      for (const name of readdirSync(dir).filter((name) => name.endsWith(".tmp"))) {
        const temp = statSync(join(dir, name), { throwIfNoEntry: false }); // it may just have been renamed
        if (temp !== undefined) modes.add((temp.mode & 0o777).toString(8));
      }
      await Bun.sleep(0);
    }
    expect(await save).toBe(true);
    expect([...modes]).toEqual(["600"]);
  });

  test("a deleted notebook is written back with the default group and permissions", async () => {
    const { path, file } = setup();
    const byDefault = statSync(path);
    if (otherGroup !== undefined) chownSync(path, byDefault.uid, otherGroup);
    chmodSync(path, 0o600);
    await file.read();
    rmSync(path);
    expect(await file.save("new\n")).toBe(true);
    expect(statSync(path).mode).toBe(byDefault.mode);
    expect(statSync(path).gid).toBe(byDefault.gid);
  });

  test("a chmod made while the temp file is written is kept", async () => {
    const { dir, path, file } = setup();
    chmodSync(path, 0o644);
    cleanups.push(await onWriteFile(dir, () => chmodSync(path, 0o600)));
    expect(await file.save("new\n")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("new\n");
    expect((statSync(path).mode & 0o777).toString(8)).toBe("600");
  });

  test("a notebook deleted while the temp file is written keeps its permissions", async () => {
    const { dir, path, file } = setup();
    chmodSync(path, 0o640);
    cleanups.push(await onWriteFile(dir, () => rmSync(path)));
    expect(await file.save("new\n")).toBe(true);
    expect((statSync(path).mode & 0o777).toString(8)).toBe("640");
  });

  test("the watcher ignores the server's own saves", async () => {
    const { file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    await file.save("# %%\nmine = 1\n");
    await settle();
    expect(changes).toEqual([]);
  });

  test("fast back-to-back saves are never reported as outside edits, even by checks made during them (#90)", async () => {
    const { path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    let burst = true;
    // The watcher waits for quiet, so it seldom checks during a save. These do, and one is always running when a save starts.
    const checks = (async () => {
      for (; burst; await Bun.sleep(0)) void file.check();
    })();
    for (let i = 0; i < 60; i++) {
      void file.save(`v${i}\n`);
      await Bun.sleep(i % 4 === 0 ? 0 : (i * 7) % 30);
    }
    await file.save("last\n");
    burst = false;
    await checks;
    await settle();
    expect(changes).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("last\n");
    writeFileSync(path, "theirs\n"); // the checks asked for during saves left the watcher working
    await reported(changes, 1);
    expect(changes).toEqual(["theirs\n"]);
  }, 10_000);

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

  test("a folder watch that fails, as Linux's may once the folder is deleted, throws nothing, and writes are still reported", async () => {
    const { path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    file["watcher"]?.emit("error", new Error("the folder is gone"));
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

  test("a save after an outside edit leaves the file alone and reports the edit (#89)", async () => {
    const { dir, path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    writeFileSync(path, "theirs\n");
    expect(await file.save("mine\n")).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("theirs\n");
    expect(changes).toEqual(["theirs\n"]);
    expect(readdirSync(dir)).toEqual(["demo.nb.py"]);
    expect(await file.save("merged\n")).toBe(true); // their text is known now
    expect(readFileSync(path, "utf8")).toBe("merged\n");
  });

  test("an outside edit made while the temp file is written is not overwritten (#89)", async () => {
    const { dir, path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    cleanups.push(await onSync(dir, () => writeFileSync(path, "theirs\n")));
    expect(await file.save("mine\n")).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("theirs\n");
  });

  test("checks don't overlap: a slow read is never reported after a newer one (#88)", async () => {
    const { dir, path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    await settle(); // the check that watch makes
    // Reading a pipe waits for its writer, so the first check stays in its read.
    const pipe = join(dir, "pipe");
    execFileSync("mkfifo", [pipe]);
    renameSync(pipe, path);
    const first = file["check"]();
    const writer = await openWriter(path);
    writeFileSync(join(dir, "edit.tmp"), "newer\n");
    renameSync(join(dir, "edit.tmp"), path);
    const second = file["check"]();
    await Bun.sleep(50); // an overlapping check would report "newer" now
    writeSync(writer, "older\n");
    closeSync(writer);
    await Promise.all([first, second]);
    expect(changes).toEqual(["older\n", "newer\n"]);
  });

  test("save syncs the temp file before the rename and the folder after it (#85)", async () => {
    const { dir, path, file } = setup("old\n");
    await file.read();
    const seen: { folder: boolean; text: string }[] = [];
    const restore = await onSync(dir, (handle) => {
      seen.push({ folder: fstatSync(handle.fd).isDirectory(), text: readFileSync(path, "utf8") });
    });
    cleanups.push(restore);
    await file.save("new\n");
    expect(seen).toEqual([
      { folder: false, text: "old\n" },
      { folder: true, text: "new\n" },
    ]);
  });

  test("a failed folder sync is kept in syncError until a save syncs, and the save still counts", async () => {
    const { dir, path, file } = setup();
    await file.read();
    const restore = await failFolderSync(dir, "EIO");
    cleanups.push(restore);
    expect(await file.save("new\n")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("new\n");
    expect(file.syncError?.message).toContain("EIO");
    restore();
    expect(await file.save("newer\n")).toBe(true);
    expect(file.syncError).toBeNull();
  });

  test.each(["EINVAL", "ENOTSUP", "EOPNOTSUPP"])("a mount that can't sync folders (%s) is no error", async (code) => {
    const { dir, file } = setup();
    await file.read();
    cleanups.push(await failFolderSync(dir, code));
    expect(await file.save("new\n")).toBe(true);
    expect(file.syncError).toBeNull();
  });

  test("saving through a symlink writes its target and keeps the link (#85)", async () => {
    const { dir, path } = setup();
    mkdirSync(join(dir, "links"));
    const link = join(dir, "links", "link.nb.py");
    symlinkSync("../demo.nb.py", link);
    const file = new NotebookFile(link);
    await file.read();
    expect(await file.save("new\n")).toBe(true);
    expect(readlinkSync(link)).toBe("../demo.nb.py");
    expect(readFileSync(path, "utf8")).toBe("new\n");
    expect(readdirSync(join(dir, "links"))).toEqual(["link.nb.py"]);
  });

  test("a file that isn't UTF-8 can't be read, and is never overwritten", async () => {
    const { path, file, changes } = setup();
    await file.read();
    file.watch((text) => changes.push(text));
    const latin1 = Buffer.from("# %%\ns = 'caf\xe9'\n", "latin1");
    writeFileSync(path, latin1);
    await expect(file.save("mine\n")).rejects.toThrow("not UTF-8 text");
    await expect(new NotebookFile(path).read()).rejects.toThrow("not UTF-8 text");
    expect(readFileSync(path).equals(latin1)).toBe(true);
    expect(changes).toEqual([]);
  });

  test("a byte order mark survives a read and a save", async () => {
    const { path, file } = setup("﻿x = 1\n");
    const text = await file.read();
    expect(text).toBe("﻿x = 1\n");
    await file.save(text);
    expect(readFileSync(path).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });
});

/** Open a pipe for writing once something reads it; a non-blocking open fails until then. */
async function openWriter(pipe: string): Promise<number> {
  const deadline = performance.now() + 4000;
  for (;;) {
    try {
      return openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (err) {
      if (performance.now() > deadline) throw err;
      await Bun.sleep(5);
    }
  }
}
