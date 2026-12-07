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

/** Make every folder sync fail with `code`. Returns a function that undoes it. */
export function failFolderSync(dir: string, code: string): Promise<() => void> {
  return onSync(dir, (handle) => {
    if (fstatSync(handle.fd).isDirectory()) throw Object.assign(new Error(`${code}: fsync failed`), { code });
  });
}
