// The open notebooks. Each file has one session, keyed by its real path, so
// another spelling or a link finds the same one: a second session would close
// the first one's live runs and start a second kernel. A session stays open
// when its last client leaves, since kernels outlive browser tabs. Only `nb check`
// gets a second one (`openFresh`). Its database is in memory, so it keeps no outputs there.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "@nb/format";
import type { ServerBroadcast } from "@nb/protocol";
import { BlobStore, blobDir, isMissing } from "../blobs/store.ts";
import { readIdleTimeout, readKeepVersions } from "../config.ts";
import { dbPath, openDb } from "../db/db.ts";
import { forgetDeleted, knownProjects, openIndex, recordProject } from "../db/projects.ts";
import { describeEnv, ensureEnv, installPackages, startKernel } from "../kernel/env.ts";
import { decode, NotebookFile } from "./file.ts";
import { RunStore } from "./runs.ts";
import { cellHash, Session, withoutSession } from "./session.ts";

interface OpenNotebook {
  readonly project: string;
  /** Pending while the session starts, so clients that arrive meanwhile share it. */
  readonly session: Promise<Session>;
}

export class SessionRegistry {
  private readonly notebooks = new Map<string, OpenNotebook>();
  /** The sessions that opened their database. `close` keeps them, as a notebook that still starts must check them. */
  private readonly started: { readonly project: string; readonly session: Session }[] = [];
  /** The sessions from `openFresh` that haven't ended. */
  private readonly fresh = new Set<Promise<Session>>();
  /** Aborts when the registry closes, to end an install that a starting session or `nb add` waits for. */
  private readonly closing = new AbortController();

  /** `index` is the index of known projects. The default one is kept in memory only. */
  constructor(private readonly index: Database = openIndex(":memory:")) {}

  /** The session of a notebook, started if there is none. `path` is relative to the project. */
  async open(projectDir: string, path: string): Promise<Session> {
    const { project, notebook } = await locate(projectDir, path);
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
      this.record(project);
      return session;
    }
    const starting = this.start(project, notebook);
    this.notebooks.set(notebook, { project, session: starting });
    starting.catch(() => this.notebooks.delete(notebook)); // the next open tries again
    const session = await starting;
    this.record(project);
    return session;
  }

  /** Start a session of a notebook for one client, which must `close` it. It records no runs and saves no edits. */
  async openFresh(projectDir: string, path: string): Promise<{ session: Session; close: () => Promise<void> }> {
    const { project, notebook } = await locate(projectDir, path);
    const starting = this.start(project, notebook, true);
    this.fresh.add(starting);
    const forget = (): void => void this.fresh.delete(starting);
    starting.catch(forget);
    const session = await starting;
    return { session, close: () => session.close().finally(forget) };
  }

  /** What a client that only reads is sent of a notebook that isn't open, so that no kernel starts. Null if it is open. */
  async unopened(projectDir: string, path: string): Promise<ServerBroadcast[] | null> {
    const { project, notebook } = await locate(projectDir, path);
    if (this.notebooks.has(notebook)) return null;
    const text = await new NotebookFile(notebook).read().catch(unreadable(notebook));
    return withoutSession(relative(project, notebook), text);
  }

  /** Install packages into a project's environment, which needs no open notebook. Resolves to what to tell the user. */
  async install(projectDir: string, packages: readonly string[], cwd: string, cancel: AbortSignal): Promise<string> {
    return installPackages(await projectFolder(projectDir), packages, this.closing.signal, cancel, cwd);
  }

  /** Create a project's environment if it has none, as opening one of its notebooks would. */
  async prepare(projectDir: string): Promise<void> {
    await ensureEnv(await projectFolder(projectDir), this.closing.signal);
  }

  /** The folders of the known projects, the one opened last first. */
  projects(): string[] {
    return knownProjects(this.index);
  }

  /**
   * `nb gc`: delete a project's old runs and unused blob files, and forget the known projects whose folder is gone.
   * Resolves to what to tell the user.
   */
  async collectGarbage(projectDir: string): Promise<string> {
    const project = await projectFolder(projectDir);
    const keep = await readKeepVersions(project);
    // No await from here on, so that no cell can show a blob that is about to be deleted.
    const open = this.sessionsOf(project);
    const shown = new Set(open.flatMap((session) => session.shownRuns()));
    let runs = 0;
    let files = 0;
    cleanUp(join(project, ".nb"), () => {
      if (!existsSync(dbPath(project))) return; // `openDb` would create one, in which no blob is used
      const db = openDb(dbPath(project));
      try {
        const store = new RunStore(db);
        for (const notebook of store.notebooks()) {
          const cells = open.find(({ path }) => path === notebook)?.cellHashes() ?? savedHashes(join(project, notebook));
          runs += store.prune(notebook, keep, cells, shown);
        }
        files = new BlobStore(blobDir(project)).collect(store.blobs());
      } finally {
        db.close();
      }
    });
    const removed = `Removed ${count(runs, "old run")} and ${count(files, "unused file")} from ${join(project, ".nb")}.`;
    const gone = cleanUp(this.index.filename, () => forgetDeleted(this.index));
    return [removed, ...gone.map((path) => `${path} is gone, so "nb ls" no longer lists it.`)].join("\n");
  }

  private sessionsOf(project: string): Session[] {
    return this.started.filter((s) => s.project === project).map(({ session }) => session);
  }

  /** Only logged when it fails, as the list must not keep a notebook from opening. */
  private record(project: string): void {
    try {
      recordProject(this.index, project);
    } catch (err) {
      console.error(`${project} was not added to ${this.index.filename} (${(err as Error).message}).`);
    }
  }

  /** Close every session, those still starting included. */
  async close(): Promise<void> {
    this.closing.abort();
    const open = [...[...this.notebooks.values()].map(({ session }) => session), ...this.fresh];
    this.notebooks.clear();
    await Promise.allSettled(open.map(async (session) => (await session).close()));
  }

  private async start(project: string, notebook: string, fresh = false): Promise<Session> {
    const file = new NotebookFile(notebook);
    const text = await file.read().catch(unreadable(notebook));
    const idleTimeoutMinutes = await readIdleTimeout(project);
    const keepVersions = await readKeepVersions(project);
    const kernel = await startKernel(project, this.closing.signal);
    // No await before the session listens to the kernel: a failed spawn is reported only once.
    try {
      // Nor one between this check and `openDb`, which would use a leftover `nb.db-wal` or `nb.db-shm`,
      // or make new ones where an open session lost its own.
      if (!fresh) for (const other of this.started) if (other.project === project) other.session.checkOtherOpen();
      const env = describeEnv(project);
      const db = openDb(fresh ? ":memory:" : dbPath(project));
      const others = (): Session[] => this.sessionsOf(project).filter((other) => other !== session);
      const session = new Session({ project, path: relative(project, notebook), text, kernel, db, idleTimeoutMinutes, keepVersions, dropOutputs: fresh, env, others });
      if (fresh) return session;
      this.started.push({ project, session });
      session.follow(file);
      return session;
    } catch (err) {
      await kernel.shutdown();
      throw err;
    }
  }
}

/** The real paths of a project folder and of a notebook in it, or why the notebook can't be opened. */
async function locate(projectDir: string, path: string): Promise<{ project: string; notebook: string }> {
  if (!isAbsolute(projectDir) || path === "") {
    throw new Error("Add ?project= with the absolute path of the project folder and &path= with the notebook's path in it.");
  }
  const project = await projectFolder(projectDir);
  const wanted = resolve(project, path);
  const notebook = await realpath(wanted).catch(unreadable(wanted));
  if (!notebook.startsWith(project + sep)) {
    throw new Error(`${notebook} is not inside the project ${project}. Open it from the project folder that contains it.`);
  }
  // Edits are saved, and saving would add cell markers to a data file.
  if (!notebook.endsWith(".py")) {
    throw new Error(`${notebook} is not a notebook. Open a .nb.py file or a plain .py file.`);
  }
  return { project, notebook };
}

function projectFolder(path: string): Promise<string> {
  return realpath(path).catch((err: Error) => {
    throw new Error(`The project folder ${path} could not be opened (${err.message}). Check that it exists and that you can read it, then try again.`);
  });
}

/** Do a part of `nb gc`. `what` is the file or folder that an error names. */
function cleanUp<T>(what: string, act: () => T): T {
  try {
    return act();
  } catch (err) {
    throw new Error(`${what} could not be cleaned up (${(err as Error).message}). Fix this, then run "nb gc" again.`);
  }
}

/** The hash of each cell in a notebook file. None if the file is gone. */
function savedHashes(path: string): string[] {
  try {
    return parse(decode(readFileSync(path))).cells.map((cell) => cellHash(cell));
  } catch (err) {
    if (isMissing(err)) return [];
    throw new Error(`${path}: ${(err as Error).message}`);
  }
}

function count(n: number, what: string): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`;
}

function unreadable(path: string): (err: Error) => never {
  return (err) => {
    throw new Error(`${path} could not be read (${err.message}). Check that the file exists and is readable UTF-8 text, then open it again.`);
  };
}
