// `nb attach <file>`: read Python code from stdin and run it in a notebook's live kernel. It is one
// more client of the notebook's session, and the server keeps the code as scratch entries. A cell
// marker ends an entry as a blank line does, so that cells can be pasted from a file. Blocks in a file
// have blank lines too. After one, the entry is held for a moment, in case the next line continues the
// block. It can't be held for longer, as someone may have typed it and wait for the output.
//
// The end of the input (ctrl-d) ends the command, as do SIGTERM and a closed terminal, which interrupt
// what runs. In a terminal, ctrl-c only interrupts that, or drops the code typed so far. With other
// input, such as a script, it ends the command, and so does code that the server refuses to run: the
// rest may build on it. In a terminal, only the lines typed by then are dropped. An error in the code
// ends nothing.
//
// shortcut: lines are read as they come, without history or arrow keys. Use the terminal mode of
// node:readline once those are wanted. In that mode, ctrl-c is a key and no signal.
import { on } from "node:events";
import { createInterface } from "node:readline";
import { isMarkerLine } from "@nb/format";
import { endSignals, openNotebook, ownLine, print, Rejected, runCode } from "./run.ts";

/** How long a block that a blank line may have ended waits for its next line. */
const HOLD_MS = 100;

/** Run what is typed until the input ends. Resolves to the exit code. */
export async function attachCommand(file: string): Promise<number> {
  const { session, kernel } = await openNotebook(file);
  const input = createInterface({ input: process.stdin });
  const inTerminal = process.stdin.isTTY;
  // In a terminal, every line is read at once: a ctrl-c after a long paste only arrives once the paste is read.
  const lines = on(input, "line", { close: ["close"], highWaterMark: inTerminal ? Number.MAX_SAFE_INTEGER : 1024 }) as AsyncIterable<[string]>;
  const signals = endSignals().filter((signal) => signal !== "SIGINT" || !inTerminal);
  let entry = new Entry();
  let running = false;
  let interrupted = false; // by ctrl-c in a terminal
  let stopped = false; // by another signal
  let unread = 0; // how many lines were read but not taken from `lines`
  let dropping = 0; // how many of those to drop
  let held: Entry | undefined; // the last entry that a blank line may have ended
  let heldUntil = 0;
  let wake = (): void => {}; // ends the wait for a line
  let kernelState = kernel.state;

  const ask = (): void => {
    if (inTerminal) process.stdout.write(entry.source === "" ? ">>> " : "... ");
  };
  const ctrlC = (): void => {
    if (running) {
      interrupted = true;
      session.send({ type: "cancel" }); // each time, as the code may have caught the interrupt before
      return;
    }
    entry = new Entry();
    process.stdout.write("\n");
    ask();
  };
  const stop = (): void => {
    stopped = true;
    input.close();
  };

  /** Run the entry. Resolves to whether to go on. */
  const run = async (): Promise<boolean> => {
    const { source, hasCode } = entry;
    entry = new Entry();
    if (!hasCode) return true;
    const runSource = () => runCode(session, { type: "scratch", source }, "", signals, (output) => print(output, session));
    running = true;
    interrupted = false;
    try {
      const status = await runSource().catch((err: unknown) => {
        if (!(err instanceof Rejected) || kernelState !== "dead") throw err;
        session.send({ type: "restart" }); // its variables are gone anyway
        return runSource();
      });
      if (!interrupted && status !== "interrupted") return !stopped;
      if (!inTerminal) {
        console.error(ownLine("The code was interrupted. Nothing after it was run."));
        return false;
      }
    } catch (err) {
      if (!inTerminal || !(err instanceof Rejected)) throw err;
      console.error(ownLine(err.message));
    } finally {
      running = false;
    }
    dropping = unread;
    return !stopped;
  };

  /** Resolves once a line is read or the input ends, but at `time` at the latest. */
  const lineBefore = (time: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, time - performance.now())); // Bun warns on stderr of a negative delay
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  session.keep = (message) => {
    if (message.type === "kernel") {
      const restarted = kernelState === "starting" && message.state === "idle";
      kernelState = message.state;
      if (restarted && message.message !== undefined) {
        if (inTerminal && !running) process.stdout.write("\n"); // the cursor is after a prompt
        console.error(ownLine(message.message));
        if (!running) ask();
      }
    }
    return running; // else nobody reads them until the next entry, and another client's outputs would pile up
  };
  input.on("line", () => {
    unread++;
    wake();
  });
  input.on("close", () => wake());
  for (const signal of signals) if (signal !== "SIGINT") process.once(signal, stop);
  if (inTerminal) process.on("SIGINT", ctrlC);
  try {
    ask();
    for await (const [line] of lines) {
      const isBlank = line.trim() === "";
      if (entry === held && !isBlank && !CONTINUES_BLOCK.test(line)) {
        if (!(await run())) return 1; // before `unread--`, so that a ctrl-c drops this line too
        ask();
      }
      unread--;
      if (dropping > 0) {
        dropping--;
        continue;
      }
      if (!isBlank) held = undefined;
      const ended = entry.add(isMarkerLine(line) && !entry.isOpen ? "" : line);
      if (ended && isBlank && entry.hasBlock && entry !== held) {
        held = entry;
        heldUntil = performance.now() + HOLD_MS;
      }
      if (entry === held) {
        if (unread === 0) await lineBefore(heldUntil);
        if (unread > 0 || stopped || entry !== held) continue; // ctrl-c drops a held entry
      }
      if ((ended || entry === held) && !(await run())) return 1;
      ask();
    }
    if (stopped) return 1;
    if (inTerminal) process.stdout.write("\n"); // ctrl-d left the cursor after a prompt
    return (await run()) ? 0 : 1;
  } finally {
    input.close();
    session.close();
  }
}

/** A string, up to the line's end if it isn't closed there, or a comment. Group 1 opens a triple-quoted one and 2 closes it. */
const STRING_OR_COMMENT = /("""|''')(?:\\[^]|(?!\1)[^])*(\1)?|(["'])(?:\\[^]|(?!\3)[^\\\n])*\3?|#.*/g;
const BLOCK_START = /^(@|(async|class|def|for|if|try|while|with)\b)/;
const CONTINUES_BLOCK = /^([ \t]|(elif|else|except|finally)\b)/;

/** Python code that is read line by line, up to where Python can run it. */
export class Entry {
  source = "";
  /** Whether it is more than comments and blank lines. */
  hasCode = false;
  hasBlock = false;
  private quote = ""; // of the string that is open
  private brackets = 0; // that are open

  /** Whether the next line starts in a string or in brackets. */
  get isOpen(): boolean {
    return this.quote !== "" || this.brackets > 0;
  }

  /**
   * Add a line, without its newline. Returns whether it ends the entry. In a block or after comments, only a blank
   * line does, but a block may go on after it. Wrong code ends like any other, so that Python says what is wrong.
   */
  add(line: string): boolean {
    const startsOpen = this.isOpen;
    const start = this.quote === "" ? "" : `${this.quote} `; // an open string is read as one that starts here
    this.source += `${line}\n`;
    this.quote = "";
    // shortcut: Python 3.12 allows an f-string's own quotes inside its braces, and brackets in there can be misread
    const code = `${start}${line}\n`.replace(STRING_OR_COMMENT, (found: string, triple?: string, closed?: string) => {
      if (found.startsWith("#")) return "";
      const open = triple === undefined ? found.endsWith("\\\n") : closed === undefined;
      if (open) this.quote = triple ?? found.charAt(0);
      return "0";
    });
    for (const [bracket] of code.matchAll(/[()[\]{}]/g)) this.brackets += "([{".includes(bracket) ? 1 : -1;
    if (code.trim() !== "") this.hasCode = true;
    if ((!startsOpen && BLOCK_START.test(code)) || (!this.isOpen && /:[ \t]*\n$/.test(code))) this.hasBlock = true;
    if (this.isOpen || code.endsWith("\\\n")) return false;
    if (!this.hasCode) return line.trim() === "";
    return !this.hasBlock || line === "";
  }
}
