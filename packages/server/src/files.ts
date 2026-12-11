// The files of a project, for the web app's sidebar: a depth-first walk that skips dot names and
// __pycache__, lists symbolic links without following them, and stops once it has more than it may list.
import { readdir } from "node:fs/promises";
import { join } from "node:path";

/** The paths under `dir` of the first `limit` entries that aren't folders, as `ProjectListing` has them. */
export async function listFiles(dir: string, limit: number): Promise<{ files: string[]; more: boolean }> {
  const files: string[] = [];
  /** True once an entry was left out for the limit. */
  const walk = async (folder: string, prefix: string): Promise<boolean> => {
    const entries = await readdir(folder, { withFileTypes: true }).catch((err: Error) => {
      throw new Error(`${folder} could not be listed (${err.message}). Check that it exists and that you can read it.`);
    });
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "__pycache__") continue;
      if (entry.isDirectory()) {
        if (await walk(join(folder, entry.name), `${prefix}${entry.name}/`)) return true;
      } else if (files.length === limit) {
        return true;
      } else {
        files.push(prefix + entry.name);
      }
    }
    return false;
  };
  const more = await walk(dir, "");
  return { files, more };
}
