// The open notebooks. Each file has one session, keyed by its real path, so
// another spelling or a link finds the same one: a second session would close
// the first one's live runs and start a second kernel. A session stays open
// when its last client leaves, since kernels outlive browser tabs.
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { readIdleTimeout } from "../config.ts";
import { dbPath, openDb } from "../db/db.ts";
import { startKernel } from "../kernel/env.ts";
import { NotebookFile } from "./file.ts";
import { Session } from "./session.ts";

interface OpenNotebook {
  readonly project: string;
  /** Pending while the session starts, so clients that arrive meanwhile share it. */
  readonly session: Promise<Session>;
}

export class SessionRegistry {
  private readonly notebooks = new Map<string, OpenNotebook>();
  /** Aborts when the registry closes, to end an install that a starting session waits for. */
  private readonly closing = new AbortController();

  /** The session of a notebook, started if there is none. `path` is relative to the project. */
  async open(projectDir: string, path: string): Promise<Session> {
    if (!isAbsolute(projectDir) || path === "") {
      throw new Error("Add ?project= with the absolute path of the project folder and &path= with the notebook's path in it.");
    }
    const project = await realpath(projectDir).catch(unreadable(projectDir));
    const wanted = resolve(project, path);
    const notebook = await realpath(wanted).catch(unreadable(wanted));
    if (!notebook.startsWith(project + sep)) {
      throw new Error(`${notebook} is not inside the project ${project}. Open it from the project folder that contains it.`);
    }
    // Edits are saved, and saving would add cell markers to a data file.
    if (!notebook.endsWith(".py")) {
      throw new Error(`${notebook} is not a notebook. Open a .nb.py file or a plain .py file.`);
    }
    const known = this.notebooks.get(notebook);
    if (known !== undefined) {
      // Its outputs are in the other project's .nb, where this client wouldn't look.
      if (known.project !== project) {
        // `nb run` finds the project itself, so only the second advice helps there.
        const advice = `Open it from there. To open it in the project ${project} instead, run "nb server stop" first. This stops all kernels, so their variables are lost.`;
        throw new Error(`${notebook} is already open in the project ${known.project}. ${advice}`);
      }
      const session = await known.session;
      await session.checkFile(); // a run asked for just after a save must run what was saved
      return session;
    }
    const session = start(project, notebook, this.closing.signal);
    this.notebooks.set(notebook, { project, session });
    session.catch(() => this.notebooks.delete(notebook)); // the next open tries again
    return session;
  }

  /** Close every session, those still starting included. */
  async close(): Promise<void> {
    this.closing.abort();
    const open = [...this.notebooks.values()];
    this.notebooks.clear();
    await Promise.allSettled(open.map(async ({ session }) => (await session).close()));
  }
}

async function start(project: string, notebook: string, closing: AbortSignal): Promise<Session> {
  const file = new NotebookFile(notebook);
  const text = await file.read().catch(unreadable(notebook));
  const idleTimeoutMinutes = await readIdleTimeout(project);
  const kernel = await startKernel(project, closing);
  // No await before the session listens to the kernel: a failed spawn is reported only once.
  try {
    const session = new Session({ path: relative(project, notebook), text, kernel, db: openDb(dbPath(project)), idleTimeoutMinutes });
    session.follow(file);
    return session;
  } catch (err) {
    await kernel.shutdown();
    throw err;
  }
}

function unreadable(path: string): (err: Error) => never {
  return (err) => {
    throw new Error(`${path} could not be read (${err.message}). Check that the file exists and is readable UTF-8 text, then open it again.`);
  };
}
