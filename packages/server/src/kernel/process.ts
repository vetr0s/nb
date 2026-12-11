// One kernel process: `python kernel.py` with NDJSON on fd 3 (see
// kernel/kernel.py and packages/protocol). The session that owns it sends
// requests and listens for messages. Interrupt is SIGINT; restart kills the
// process and spawns a fresh one, so all in-memory state is lost.
// Spawned with node:child_process because its extra stdio pipe is duplex.

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { KernelMessage, KernelRequest } from "@nb/protocol";
import kernelFile from "../../../../kernel/kernel.py" with { type: "file" };
import { stateDir, writeStateFile } from "../state.ts";

/** kernel/kernel.py in this repository. In the compiled CLI, the copy `unpackKernel` makes. */
export const KERNEL_PATH = Bun.isStandaloneExecutable ? join(stateDir(), "kernel.py") : kernelFile;

/** Python can't read a file inside the compiled CLI, so copy it out before any kernel starts. */
export async function unpackKernel(): Promise<void> {
  if (Bun.isStandaloneExecutable) await writeStateFile(stateDir(), "kernel.py", await Bun.file(kernelFile).text());
}

export interface KernelOptions {
  /** The interpreter to run, e.g. `<project>/.venv/bin/python`. */
  readonly python: string;
  /** Working directory of the kernel: the project folder. */
  readonly cwd: string;
  readonly kernelPath?: string;
  /** Extra environment variables, e.g. NB_BLOB_DIR. */
  readonly env?: Readonly<Record<string, string>>;
}

export type MessageListener = (message: KernelMessage) => void;
/**
 * Called when a process ends on its own (not through restart, stop or shutdown), or
 * the first one could not start; `error` then says what happened and what to do.
 */
export type ExitListener = (code: number | null, signal: NodeJS.Signals | null, error?: string) => void;

const SHUTDOWN_GRACE_MS = 2000;

export class KernelProcess {
  private child: ChildProcess;
  /** The current process sent its `ready`. */
  private isReady = false;
  private readonly messageListeners = new Set<MessageListener>();
  private readonly exitListeners = new Set<ExitListener>();
  /** Processes being stopped on purpose: their exit is not reported. */
  private readonly stopping = new Set<ChildProcess>();
  /** The restart in progress; concurrent callers share it. */
  private restarting: Promise<string | undefined> | null = null;
  /** Set when shutdown begins; nothing is sent or started after it. */
  private closed = false;

  constructor(private readonly options: KernelOptions) {
    this.child = this.spawn();
  }

  /** The current process id; it changes on restart. */
  get pid(): number | undefined {
    return this.child.pid;
  }

  get ready(): boolean {
    return this.isReady;
  }

  onMessage(listener: MessageListener): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onExit(listener: ExitListener): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /** Send a request. Dropped when the process isn't running, and once shutdown began. */
  send(request: KernelRequest): void {
    if (!this.closed) this.write(request);
  }

  /** Raise KeyboardInterrupt in the running cell, once it sent `started`. Ends a process that is still starting. */
  interrupt(): void {
    this.child.kill("SIGINT");
  }

  /**
   * Kill the process and start a fresh one. Messages from the old one stop.
   * Calls made while a restart is in progress share it, so only one new
   * process is started. Resolves once it runs, or to why it could not start
   * and what to do. Does nothing once shutdown began.
   */
  async restart(): Promise<string | undefined> {
    if (this.closed) return undefined;
    this.restarting ??= this.respawn().finally(() => {
      this.restarting = null;
    });
    return this.restarting;
  }

  private async respawn(): Promise<string | undefined> {
    await this.kill(this.child);
    if (this.closed) return undefined;
    try {
      this.child = this.spawn();
      await once(this.child, "spawn"); // rejects on "error"
      return undefined;
    } catch (err) {
      return this.startFailure(err as NodeJS.ErrnoException);
    }
  }

  /** Stop the kernel for good. */
  async shutdown(): Promise<void> {
    this.closed = true;
    await this.restarting;
    await this.stop();
  }

  /** Ask the process to exit, and kill it if it doesn't within a grace period. `restart` starts a new one. */
  async stop(): Promise<void> {
    const child = this.child;
    if (!isRunning(child)) return;
    this.stopping.add(child);
    const exited = waitForExit(child);
    this.write({ type: "shutdown" });
    const timer = setTimeout(() => child.kill("SIGKILL"), SHUTDOWN_GRACE_MS);
    await exited;
    clearTimeout(timer);
  }

  private write(request: KernelRequest): void {
    const channel = channelOf(this.child);
    if (channel !== null && channel.writable) channel.write(`${JSON.stringify(request)}\n`);
  }

  private startFailure(error: NodeJS.ErrnoException): string {
    return error.code === "ENOENT"
      ? `Python was not found at ${this.options.python}. Recreate the project's environment (.venv), then restart the kernel.`
      : `The kernel could not start (${error.message}). Check the project's Python, then restart the kernel.`;
  }

  private spawn(): ChildProcess {
    this.isReady = false;
    const child = spawn(this.options.python, [this.options.kernelPath ?? KERNEL_PATH], {
      cwd: this.options.cwd,
      env: { ...process.env, ...this.options.env },
      // stdout and stderr are the user's terminal-level output (crashes,
      // C-level prints), not protocol; fd 3 is a duplex socket.
      stdio: ["ignore", "inherit", "inherit", "pipe"],
    });
    // A failed spawn (e.g. a deleted .venv) emits "error", not "exit".
    // Unhandled, it would crash the server.
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (child !== this.child || this.stopping.has(child)) return;
      if (this.restarting !== null) return; // the restart reports it
      for (const listener of this.exitListeners) listener(null, null, this.startFailure(error));
    });
    const channel = channelOf(child);
    if (channel === null) return child; // the spawn failed; "error" reports it
    let buffered = "";
    channel.setEncoding("utf8");
    channel.on("data", (chunk: string) => {
      if (child !== this.child) return; // a restarted-away process
      buffered += chunk;
      if (!chunk.includes("\n")) return; // searching a long line again for each of its chunks is slow
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        this.deliver(line);
        newline = buffered.indexOf("\n");
      }
    });
    channel.on("error", () => {}); // the exit event reports a dead kernel
    child.on("exit", (code, signal) => {
      if (child !== this.child || this.stopping.has(child)) return;
      for (const listener of this.exitListeners) listener(code, signal);
    });
    return child;
  }

  private async kill(child: ChildProcess): Promise<void> {
    if (!isRunning(child)) return;
    const exited = waitForExit(child);
    // One that `stop` already asked to exit gets its grace period, to write its open files.
    if (!this.stopping.has(child)) child.kill("SIGKILL");
    this.stopping.add(child);
    await exited;
  }

  private deliver(line: string): void {
    if (line.trim() === "") return;
    let message: KernelMessage;
    try {
      message = JSON.parse(line) as KernelMessage;
    } catch {
      return; // the kernel only writes JSON lines; anything else is not a message
    }
    if (message.type === "ready") this.isReady = true;
    for (const listener of this.messageListeners) listener(message);
  }
}

/** The fd 3 socket, or null when the process never started. */
function channelOf(child: ChildProcess): Socket | null {
  return (child.stdio[3] as Socket | null | undefined) ?? null;
}

/** Started and not yet exited. A process that failed to spawn has no pid. */
function isRunning(child: ChildProcess): boolean {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

function waitForExit(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (!isRunning(child)) resolve();
    else child.once("exit", () => resolve());
  });
}
