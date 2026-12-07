import { fstatSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

/** Call `before` ahead of every FileHandle.sync; the sync fails if it throws. Returns a function that undoes it. */
export async function onSync(dir: string, before: (handle: FileHandle) => void): Promise<() => void> {
  const handle = await open(dir, "r");
  const proto = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  const sync = proto.sync;
  proto.sync = async function (this: FileHandle) {
    before(this);
    return sync.call(this);
  };
  return () => void (proto.sync = sync);
}

/** Call `before` ahead of every FileHandle.writeFile. Returns a function that undoes it. */
export async function onWriteFile(dir: string, before: () => void): Promise<() => void> {
  const handle = await open(dir, "r");
  const proto = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  const writeFile = proto.writeFile;
  proto.writeFile = async function (this: FileHandle, ...args: Parameters<FileHandle["writeFile"]>) {
    before();
    return writeFile.apply(this, args);
  };
  return () => void (proto.writeFile = writeFile);
}

/**
 * Make every open file seem to have another group, and FileHandle.chown call
 * `before` and fail with EPERM. Returns a function that undoes it.
 */
export async function failChown(dir: string, before?: (handle: FileHandle) => void): Promise<() => void> {
  const handle = await open(dir, "r");
  const proto = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  const { chown, stat } = proto;
  proto.chown = async function (this: FileHandle) {
    before?.(this);
    throw Object.assign(new Error("EPERM: operation not permitted, fchown"), { code: "EPERM" });
  };
  proto.stat = async function (this: FileHandle) {
    const stats = fstatSync(this.fd);
    stats.gid += 1;
    return stats;
  } as FileHandle["stat"];
  return () => void Object.assign(proto, { chown, stat });
}

/** Make every folder sync fail with `code`. Returns a function that undoes it. */
export function failFolderSync(dir: string, code: string): Promise<() => void> {
  return onSync(dir, (handle) => {
    if (fstatSync(handle.fd).isDirectory()) throw Object.assign(new Error(`${code}: fsync failed`), { code });
  });
}
