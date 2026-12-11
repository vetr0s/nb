// `nb attach <file>`: read Python code from stdin and run it in a notebook's live kernel. It is one
// more client of the notebook's session, and the server keeps the code as scratch entries. A cell
// marker ends an entry as a blank line does, so that cells can be pasted from a file.
//
// The end of the input (ctrl-d) ends the command, as do SIGTERM and a closed terminal, which interrupt
// what runs. In a terminal, ctrl-c only interrupts that, or drops the code typed so far. With other
// input, such as a script, it ends the command, and so does code that the server refuses to run: the
// rest may build on it. An error in the code ends nothing.
//
// shortcut: lines are read as they come, without history or arrow keys. Use the terminal mode of
// node:readline once those are wanted. In that mode, ctrl-c is a key and no signal.
import { createInterface } from "node:readline";
import { isMarkerLine } from "@nb/format";
import { endSignals, openNotebook, ownLine, print, Rejected, runCode } from "./run.ts";

/** Run what is typed until the input ends. Resolves to the exit code. */
export async function attachCommand(file: string): Promise<number> {
  const { session, kernel } = await openNotebook(file);
  const input = createInterface({ input: process.stdin });
  const inTerminal = process.stdin.isTTY;
  const signals = endSignals();
  let entry = ""; // the lines of an entry that isn't complete
  let running = false;
  let stopped = false; // by a signal
  let kernelState = kernel.state;

  const ask = (): void => {
    if (inTerminal) process.stdout.write(entry === "" ? ">>> " : "... ");
  };
  const dropEntry = (): void => {
    entry = "";
    process.stdout.write("\n");
    ask();
  };
  const stop = (): void => {
    stopped = true;
    input.close();
  };

  /** Run the entry. Resolves to whether to go on. */
  const run = async (): Promise<boolean> => {
    const source = entry;
    entry = "";
    if (source.trim() === "") return true;
    const runSource = () => runCode(session, { type: "scratch", source }, "", signals, (output) => print(output, session));
    running = true;
    process.off("SIGINT", dropEntry);
    try {
      const status = await runSource().catch((err: unknown) => {
        if (!(err instanceof Rejected) || kernelState !== "dead") throw err;
        session.send({ type: "restart" }); // its variables are gone anyway
        return runSource();
      });
      if (inTerminal || status !== "interrupted") return !stopped;
      console.error(ownLine("The code was interrupted. Nothing after it was run."));
      return false;
    } catch (err) {
      if (!inTerminal || !(err instanceof Rejected)) throw err;
      console.error(ownLine(err.message));
      return !stopped;
    } finally {
      running = false;
      if (inTerminal) process.on("SIGINT", dropEntry);
    }
  };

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
  for (const signal of signals) if (signal !== "SIGINT") process.once(signal, stop);
  if (inTerminal) process.on("SIGINT", dropEntry);
  try {
    ask();
    for await (const line of input) {
      entry += isMarkerLine(line) ? "\n" : `${line}\n`;
      if (!isUnfinished(entry) && !(await run())) return 1;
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
const INNER_BRACKETS = /[([{][^()[\]{}]*[)\]}]/g;

/**
 * Whether Python needs more lines to run `source`: it ends in a bracket, in a string or after a `\`, or
 * it has a block, which a blank line ends. Wrong code counts as complete, so that Python says what is wrong.
 */
export function isUnfinished(source: string): boolean {
  // shortcut: Python 3.12 allows an f-string's own quotes inside its braces, and brackets in there can be misread
  let code = source.replace(STRING_OR_COMMENT, (text: string, opened?: string, closed?: string) => {
    if (text.startsWith("#")) return "";
    const open = opened === undefined ? text.endsWith("\\\n") : closed === undefined;
    return open ? "(" : "0";
  });
  for (let before = ""; before !== code; ) {
    before = code;
    code = code.replace(INNER_BRACKETS, "0");
  }
  if (/[([{]|\\\n$/.test(code)) return true;
  const hasBlock = /^(@|(async|class|def|for|if|try|while|with)\b)|:[ \t]*$/m.test(code);
  return hasBlock && !source.endsWith("\n\n");
}
