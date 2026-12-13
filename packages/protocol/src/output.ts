// The rules for showing outputs as text. The page, reports and `nb run` share them, so they show the same.
import type { Output } from "./client.ts";
import { CSV_COLUMNS, CSV_ROWS, FRAME_SHAPE, type OutputData } from "./kernel.ts";

export function chomp(text: string): string {
  return text.replace(/\n+$/, "");
}

/** The outputs with each run of stream text as one, as a terminal would show it. */
export function joinStreams(outputs: readonly Output[]): Output[] {
  const joined: Output[] = [];
  for (const output of outputs) {
    const last = joined.at(-1);
    if (output.kind === "stream" && last?.kind === "stream") joined[joined.length - 1] = { ...last, text: last.text + output.text };
    else joined.push(output);
  }
  return joined;
}

/** An ANSI CSI sequence, such as an SGR colour: ESC [, parameter bytes, intermediate bytes, a final byte. */
const CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;

/** Stream text as a terminal leaves it: each line from its last `\r`, a trailing one aside, and no CSI sequences. */
export function asTerminal(text: string): string {
  return text
    .replace(CSI, "")
    .split("\n")
    .map((line) => {
      const kept = line.replace(/\r+$/, "");
      return kept.slice(kept.lastIndexOf("\r") + 1);
    })
    .join("\n");
}

/** Whether a frame has rows, or columns, past those of its CSV. Its shape says, as the CSV has a line per column level. */
export function csvCut(data: readonly OutputData[]): { rows: boolean; columns: boolean } {
  const [rows = 0, columns = 0] = data.find((d) => d.mime === FRAME_SHAPE)?.text?.split("×").map(Number) ?? [];
  return { rows: rows > CSV_ROWS, columns: columns > CSV_COLUMNS };
}

/** The traceback, or the error's type and message when it has none. */
export function errorText(error: Extract<Output, { kind: "error" }>): string {
  return error.traceback.join("") || `${error.ename}: ${error.evalue}\n`;
}
