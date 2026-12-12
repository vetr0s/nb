// `nb` without arguments: open a notebook of the current folder in the browser, on the server's own page.
// The page shows one notebook, so with several this opens the one changed last: edits are saved at once.
import { spawn } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { projectOf } from "./run.ts";
import { startServer } from "./server.ts";

/** Open the notebook. Resolves to the exit code. */
export async function openCommand(): Promise<number> {
  const notebook = lastChanged(process.cwd());
  const project = projectOf(dirname(notebook));
  const { info } = await startServer();
  // The token is only for the first load, which turns it into a cookie and drops it from the URL.
  const url = `http://127.0.0.1:${info.port}/?${new URLSearchParams({ token: info.token, project, path: relative(project, notebook) })}`;
  await openInBrowser(url);
  console.log(`Opened ${basename(notebook)} in the browser.`);
  return 0;
}

/** The real path of the notebook in `folder` that changed last. */
function lastChanged(folder: string): string {
  const notebooks = readdirSync(folder).flatMap((name) => {
    const stat = name.endsWith(".nb.py") ? statSync(join(folder, name), { throwIfNoEntry: false }) : undefined;
    return stat?.isFile() === true ? [{ name, changed: stat.mtimeMs }] : [];
  });
  const last = notebooks.sort((a, b) => b.changed - a.changed)[0];
  if (last === undefined) throw new Error(`There is no notebook (.nb.py) in ${folder}. Run nb in a folder that has one, or make one with "nb new".`);
  return realpathSync(join(folder, last.name));
}

function openInBrowser(url: string): Promise<void> {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const failed = (reason: string): Error => new Error(`The browser could not be opened (${reason}). Open this link in it: ${url}`);
  return new Promise((resolve, reject) => {
    // Ignored, as a browser that xdg-open starts would keep writing to this terminal.
    const child = spawn(opener, [url], { stdio: "ignore" });
    child.once("error", (err) => reject(failed(err.message)));
    child.once("exit", (code) => (code === 0 ? resolve() : reject(failed(`${opener} exited with code ${code}`))));
  });
}
