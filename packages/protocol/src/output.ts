// The rules for showing outputs as text. The page, reports and `nb run` share them, so they show the same.
import type { Output } from "./client.ts";
import { CSV_COLUMNS, CSV_KEPT, CSV_ROWS, FRAME_SHAPE, type OutputData } from "./kernel.ts";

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

/** A piece of a line in one ANSI colour, 0 to 15, or null for the default. */
export interface Span {
  readonly text: string;
  readonly color: number | null;
}

/** A `\r`, or an ANSI CSI sequence: ESC [, parameter bytes, intermediate bytes, a final byte. Group 1 is an SGR's parameters. */
const CONTROL = /\r|\u001b\[(?:([0-9;]*)m|[0-?]*[ -/]*[@-~])/g;
/** The start of a CSI sequence, at the end of a text. */
const UNFINISHED = /\u001b(?:\[[0-?]*[ -/]*)?$/y;

/**
 * Stream text as a terminal leaves it, written a piece at a time: each line from its last `\r`, a trailing one aside.
 * Of CSI sequences, only SGR colours count. One split between two pieces counts once the second comes.
 */
class Terminal {
  /** The line being written. */
  line: Span[] = [];
  private color: number | null = null;
  /** Whether a `\r` came after the line's text, so more text replaces it. */
  private returned = false;
  /** An unfinished CSI sequence that ended the last piece. */
  private rest = "";

  /** `ended` gets each line as its `\n` comes. */
  constructor(private readonly ended: (line: Span[]) => void) {}

  write(piece: string): void {
    let text = this.rest + piece;
    const escape = text.lastIndexOf("\u001b");
    UNFINISHED.lastIndex = escape;
    this.rest = escape >= 0 && UNFINISHED.test(text) ? text.slice(escape) : "";
    if (this.rest !== "") text = text.slice(0, escape);
    text.split("\n").forEach((part, i) => {
      if (i > 0) this.endLine();
      let at = 0;
      // Not `matchAll`, as an iterator for each line took half of the time of `asTerminal`.
      for (let match: RegExpExecArray | null; (match = CONTROL.exec(part)) !== null; ) {
        this.add(part.slice(at, match.index));
        at = CONTROL.lastIndex;
        if (match[0] === "\r") this.returned = true;
        else if (match[1] !== undefined) this.setColor(match[1]);
      }
      this.add(part.slice(at));
    });
  }

  private add(text: string): void {
    if (text === "") return;
    if (this.returned) this.line = [];
    this.returned = false;
    const last = this.line.at(-1);
    if (last?.color === this.color) this.line[this.line.length - 1] = { text: last.text + text, color: this.color };
    else this.line.push({ text, color: this.color });
  }

  private endLine(): void {
    this.ended(this.line);
    this.line = [];
    this.returned = false;
  }

  /** Follows an SGR sequence's foreground colours. Background colours and 256 or RGB colours past the first 16 show as none. */
  private setColor(parameters: string): void {
    const codes = parameters.split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]!;
      if (code === 0 || code === 39) this.color = null;
      else if (code >= 30 && code <= 37) this.color = code - 30;
      else if (code >= 90 && code <= 97) this.color = code - 82;
      else if (code === 38 || code === 48) {
        const [kind, n = 16] = codes.slice(i + 1, i + 3);
        if (code === 38) this.color = kind === 5 && n < 16 ? n : null;
        i += kind === 5 ? 2 : kind === 2 ? 4 : 1;
      }
    }
  }
}

/** The last lines of stream text that a terminal shows, written a piece at a time. */
export class Scrollback {
  /** The lines that ended. Once it has twice `keep`, it drops all but the last `keep`. */
  readonly lines: Span[][] = [];
  /** How many lines it dropped. */
  dropped = 0;
  /** Empty lines that ended after `lines`. They drop no lines until text follows, so a blank end can't push text out. */
  private blanks = 0;
  private readonly terminal = new Terminal((line) => this.end(line));

  constructor(private readonly keep: number) {}

  /** The line being written. */
  get line(): readonly Span[] {
    return this.terminal.line;
  }

  write(piece: string): void {
    this.terminal.write(piece);
    if (this.line.length > 0) this.flush();
  }

  private end(line: Span[]): void {
    if (line.length === 0) return void this.blanks++;
    this.flush();
    this.push(line);
  }

  private flush(): void {
    for (; this.blanks > 0; this.blanks--) this.push([]);
  }

  private push(line: Span[]): void {
    this.lines.push(line);
    if (this.lines.length < 2 * this.keep) return;
    this.dropped += this.lines.length - this.keep;
    this.lines.splice(0, this.lines.length - this.keep);
  }
}

/** Stream text as a terminal leaves it, without colours. */
export function asTerminal(text: string): string {
  const lines: string[] = [];
  const terminal = new Terminal((line) => lines.push(plain(line)));
  terminal.write(text);
  lines.push(plain(terminal.line));
  return lines.join("\n");
}

/** A line's text. One span is the usual case, and joining each took twice as long as all else in `asTerminal`. */
function plain(line: readonly Span[]): string {
  return line.length === 1 ? line[0]!.text : line.map((span) => span.text).join("");
}

/** A frame's rows and columns, and how many of each its CSV holds. Its shape says, as the CSV has a line per column level. */
function csvShape(data: readonly OutputData[]): { rows: number; columns: number; keptRows: number; keptColumns: number } {
  const [rows = 0, columns = 0] = data.find((d) => d.mime === FRAME_SHAPE)?.text?.split("×").map(Number) ?? [];
  const kept = data.find((d) => d.mime === CSV_KEPT)?.text;
  return { rows, columns, keptRows: kept === undefined ? Math.min(rows, CSV_ROWS) : Number(kept), keptColumns: Math.min(columns, CSV_COLUMNS) };
}

/** Whether a frame has rows, or columns, past those of its CSV. */
export function csvCut(data: readonly OutputData[]): { rows: boolean; columns: boolean } {
  const { rows, columns, keptRows, keptColumns } = csvShape(data);
  return { rows: rows > keptRows, columns: columns > keptColumns };
}

/** What a frame's CSV holds of it, as "the first 1,000 of 2,000 rows and 100 of 101 columns", or undefined if all of it. */
export function csvPart(data: readonly OutputData[]): string | undefined {
  const { rows, columns, keptRows, keptColumns } = csvShape(data);
  const count = (n: number): string => n.toLocaleString("en");
  const wide = columns > keptColumns ? `${count(keptColumns)} of ${count(columns)} columns` : "";
  if (keptRows === 0 && rows > 0) return `the header, not its ${count(rows)} ${rows === 1 ? "row" : "rows"}${wide === "" ? "" : `, and the first ${wide}`}`;
  const parts = [rows > keptRows ? `${count(keptRows)} of ${count(rows)} rows` : "", wide].filter((part) => part !== "");
  return parts.length === 0 ? undefined : `the first ${parts.join(" and ")}`;
}

/** The traceback, or the error's type and message when it has none. */
export function errorText(error: Extract<Output, { kind: "error" }>): string {
  return error.traceback.join("") || `${error.ename}: ${error.evalue}\n`;
}
