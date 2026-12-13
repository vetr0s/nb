// Split a .nb.py file into cells.
//
// Layout rules (the inverse of what serialize writes):
// - A leading byte order mark isn't text, else it would hide the first marker.
//   It is dropped, and `bom` records it to write back (#25).
// - Line endings: if every "\n" is preceded by "\r" the file is CRLF; every
//   "\r\n" becomes "\n" in cell sources, and `eol` records the style to write
//   back. A file with mixed endings is LF, so a stray CRLF line doesn't turn
//   the whole file into CRLF. Body lines keep their "\r", but a marker line's
//   "\r" and a "\r\n" separator line are not preserved in that case (#24).
// - Text before the first `# %%` marker becomes a leading code cell with no
//   marker (`hasMarker: false`). A file that starts with a marker has none.
// - A cell's body is the text from the end of its marker line to the start of
//   the next marker line. Every line in it keeps its "\n", so a source either
//   is empty or ends in "\n" (the last cell may lack it when the file does).
// - nb separates cells with one blank line. For every cell but the last, that
//   separator is dropped from the source: a body ending in a blank line loses
//   one "\n". A body without a blank line keeps everything.
// - Markdown cells drop the `# ` prefix from each line, and a bare `#` line
//   becomes an empty line, keeping the CR it may have in a mixed file (#42).
//   Lines without the prefix are kept as they are.
// - A malformed marker still opens a cell, so no text moves into the cell
//   above. The cell keeps the marker line verbatim in `invalidMarker`, and
//   the problem is reported in `errors`. The file is never rejected.
//   Its body is kept verbatim as code, with no markdown stripping, even when
//   the marker says `[md]`, so the file still round-trips.
// - `spans` holds each cell's lines: from its marker line, or line 1 for a
//   leading cell, to the line before the next marker or the file's last line.

import type { Cell, CellKind } from "./cell.ts";
import { isMarkerLine, parseMarker } from "./marker.ts";

export type Eol = "\n" | "\r\n";

/** A malformed marker. `line` and `column` are 1-based, for showing to the user. */
export interface ParseError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

/** A cell's lines in the file, 1-based and inclusive. */
export interface LineSpan {
  readonly first: number;
  readonly last: number;
}

export interface ParsedNotebook {
  readonly cells: readonly Cell[];
  /** One per cell, in the same order. */
  readonly spans: readonly LineSpan[];
  readonly eol: Eol;
  readonly bom: boolean;
  readonly errors: readonly ParseError[];
}

export const BOM = "\uFEFF";

interface Header {
  readonly kind: CellKind;
  readonly cell: Omit<Cell, "source" | "kind">;
}

/** Parse a whole notebook file. Never throws; marker problems go in `errors`. */
export function parse(file: string): ParsedNotebook {
  const bom = file.startsWith(BOM);
  const text = bom ? file.slice(BOM.length) : file;
  const eol: Eol = isCrlf(text) ? "\r\n" : "\n";
  const normalized = eol === "\r\n" ? text.replaceAll("\r\n", "\n") : text;
  const lines = splitLines(normalized);

  const errors: ParseError[] = [];
  const cells: Cell[] = [];
  const spans: LineSpan[] = [];
  let header: Header | null = null;
  let body: string[] = [];
  let first = 1;

  /** End the cell on the line `last`. */
  const flush = (last: number): void => {
    if (header === null && body.length === 0) return; // no leading text
    const raw = body.join("");
    const source = last === lines.length ? raw : dropSeparator(raw);
    const kind = header?.kind ?? "code";
    const base = header?.cell ?? { attrs: [], hasMarker: false };
    cells.push({ ...base, kind, source: kind === "md" ? stripMarkdown(source) : source });
    spans.push({ first, last });
  };

  lines.forEach((line, index) => {
    const content = line.endsWith("\n") ? line.slice(0, -1) : line;
    if (!isMarkerLine(content)) {
      body.push(line);
      return;
    }
    flush(index);
    body = [];
    first = index + 1;
    const result = parseMarker(content);
    if (result !== null && result.ok) {
      const { ok: _, kind, ...marker } = result;
      header = { kind, cell: { ...marker, hasMarker: true } };
    } else {
      // isMarkerLine was true, so parseMarker returned an error, not null.
      const column = result === null ? 0 : result.column;
      const message = result === null ? "Unreadable marker." : result.message;
      errors.push({ line: index + 1, column: column + 1, message });
      header = { kind: "code", cell: { attrs: [], hasMarker: true, invalidMarker: content } };
    }
  });
  flush(lines.length);

  return { cells, spans, eol, bom, errors };
}

/** True when the text has line breaks and every one of them is "\r\n". */
function isCrlf(text: string): boolean {
  const lf = text.split("\n").length - 1;
  return lf > 0 && text.split("\r\n").length - 1 === lf;
}

/** Split into lines that keep their "\n". The last line may lack one. */
function splitLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", start)) {
    lines.push(text.slice(start, i + 1));
    start = i + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** Drop the blank separator line nb writes after every cell but the last. */
function dropSeparator(body: string): string {
  return body === "\n" || body.endsWith("\n\n") ? body.slice(0, -1) : body;
}

/** Remove the `# ` comment prefix from each markdown line. */
function stripMarkdown(source: string): string {
  return splitLines(source)
    .map((line) => {
      if (line.startsWith("# ")) return line.slice(2);
      if (/^#\r?\n?$/.test(line)) return line.slice(1);
      return line;
    })
    .join("");
}
