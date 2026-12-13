// `nb` without arguments: open a notebook of the current folder in the browser, on the server's own page or Vite's.
// The page shows one notebook, so with several this opens the one changed last: edits are saved at once.
//
// Other local users can read a process's arguments, and xdg-open passes its own to the browser it starts.
// So the opener gets a file in the state folder that only this user can read, and the file holds the token.
import { spawn } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { text } from "node:stream/consumers";
import { askServer, leadsHere, stateDir, writeOpenPage } from "@nb/server/state";
import { OTHER_VERSION, projectOf } from "./run.ts";
import { startServer } from "./server.ts";

/** How long the opener has to report a failure. One that runs longer is taken to have opened the browser. */
const OPENER_WAIT_MS = 2000;

/** Open the notebook. Resolves to the exit code. */
export async function openCommand(): Promise<number> {
  const notebook = lastChanged(process.cwd());
  const project = projectOf(dirname(notebook));
  const { info } = await startServer();
  // Under bun run dev, Vite serves the page being edited, and the server's own build may be old or missing.
  // Another app may hold Vite's port. The check sends it the token, but the server already lets that origin's pages in.
  const vite = info.page !== undefined && (await leadsHere(info, info.page)) ? info.page : undefined;
  if (vite === undefined) {
    // Asked first, as the tab of a server that can't show the page would say only "not found".
    const page = await askServer(info, "/");
    const said = await text(page);
    if (page.statusCode === 404 && said === "not found") throw new Error(OTHER_VERSION);
    if (page.statusCode !== 200) throw new Error(said);
  }
  // The token is only for the first load, which turns it into a cookie and drops it from the URL.
  const origin = vite ?? `http://127.0.0.1:${info.port}`;
  const url = `${origin}/?${new URLSearchParams({ token: info.token, project, path: relative(project, notebook) })}`;
  await openInBrowser(url);
  // A snap browser can't read the hidden state folder, and no other user sees this terminal.
  console.log(`Opened ${basename(notebook)} in the browser. If it shows no notebook, open ${url}`);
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

async function openInBrowser(url: string): Promise<void> {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const failed = (reason: string): Error => new Error(`The browser could not be opened (${reason}). Open this link in it: ${url}`);
  // URLSearchParams encodes every other character that HTML would read.
  const href = url.replaceAll("&", "&amp;");
  const redirect = await writeOpenPage(stateDir(), `<!doctype html><meta http-equiv="refresh" content="0;url=${href}"><a href="${href}">Open the notebook</a>\n`);
  return new Promise((resolve, reject) => {
    // Ignored, as a browser that xdg-open starts would keep writing to this terminal. Detached, so it outlives nb.
    const child = spawn(opener, [redirect], { stdio: "ignore", detached: true });
    child.unref();
    // Without a desktop, xdg-open runs the browser in the foreground, and it exits only when the browser does.
    const waited = setTimeout(resolve, OPENER_WAIT_MS);
    child.once("error", (err) => reject(failed(err.message)));
    child.once("exit", (code) => {
      clearTimeout(waited);
      if (code === 0) resolve();
      else reject(failed(`${opener} exited with code ${code}`));
    });
  });
}
