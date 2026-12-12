// Write cells back as .nb.py text: the inverse of parse.
//
// What nb writes (and parse reads back unchanged):
// - A byte order mark first, if the notebook had one (`bom`).
// - Each marked cell starts with its marker line: `# %%`, then its `title`,
//   then ` [md]` for markdown (or the `[markdown]` it was read with, see
//   `mdTag`), then each attribute after one space (see `formatAttr`). A cell
//   whose marker couldn't be read writes `invalidMarker` verbatim instead.
// - Only the first cell may have no marker (leading text), and only as plain
//   code. Any other cell with `hasMarker: false` gets a marker anyway, since
//   without one its text would join the cell above, or its kind and attrs
//   would be lost.
// - Markdown lines get the `# ` prefix, and an empty line becomes `#`, also
//   one that is only a CR (#42).
//   A cell with an invalid marker keeps its body verbatim, as parse read it.
// - One blank line follows every cell but the last. A body before it that
//   doesn't end in a newline gets one, since parse can't tell it apart.
// - Line endings are "\n", turned into "\r\n" when `eol` says so.
//
// For a hand-written file the result is as close as possible, not exact
// (#5, #22, #24): marker whitespace becomes single spaces, a missing or
// "\r\n" separator becomes "\n\n" (in a mixed-ending file), a marker line's
// CR in a mixed-ending file is dropped, markdown lines without the `# `
// prefix gain it, and a final `#` without a newline is dropped.
//
// A body line that would read back as a marker (e.g. a markdown line
// starting with `%% `) makes serialize throw rather than write a file that
// splits the cell (#21).

import type { Cell } from "./cell.ts";
import { formatAttr, isMarkerLine } from "./marker.ts";
import { BOM, type Eol } from "./parse.ts";

/** `bom` is the byte order mark that parse found; without it none is written. */
export interface Notebook {
  readonly cells: readonly Cell[];
  readonly eol: Eol;
  readonly bom?: boolean;
}

/** Serialize a notebook. Throws when a cell's text can't be written safely. */
export function serialize(notebook: Notebook): string {
  const { cells } = notebook;
  const parts = cells.map((cell, index) => {
    const marker = needsMarker(cell, index) ? markerLine(cell) + "\n" : "";
    let body = cell.invalidMarker === undefined && cell.kind === "md" && marker !== ""
      ? addMarkdownPrefix(cell.source)
      : cell.source;
    checkBody(body, index);
    if (index < cells.length - 1) {
      if (body !== "" && !body.endsWith("\n")) body += "\n";
      body += "\n";
    }
    return marker + body;
  });
  const text = (notebook.bom === true ? BOM : "") + parts.join("");
  return notebook.eol === "\r\n" ? text.replace(/\r?\n/g, "\r\n") : text;
}

function needsMarker(cell: Cell, index: number): boolean {
  if (cell.hasMarker || index > 0) return true;
  return cell.kind === "md" || cell.attrs.length > 0 || cell.invalidMarker !== undefined || cell.title !== undefined;
}

/** The marker line of a cell, without its line ending. */
export function markerLine(cell: Pick<Cell, "kind" | "attrs" | "invalidMarker" | "mdTag" | "title">): string {
  if (cell.invalidMarker !== undefined) return cell.invalidMarker;
  const title = cell.title === undefined ? [] : [cell.title];
  const tag = cell.kind === "md" ? [cell.mdTag ?? "[md]"] : [];
  return ["# %%", ...title, ...tag, ...cell.attrs.map(formatAttr)].join(" ");
}

/** Comment out markdown lines: `# ` before each line, `#` for an empty one. */
export function addMarkdownPrefix(source: string): string {
  const lines = source.split("\n");
  return lines
    .map((line, i) => {
      if (line === "" && i === lines.length - 1) return ""; // the piece after a final "\n" is not a line
      return line === "" || line === "\r" ? `#${line}` : `# ${line}`;
    })
    .join("\n");
}

function checkBody(body: string, index: number): void {
  for (const line of body.split("\n")) {
    if (isMarkerLine(line)) {
      throw new Error(
        `Cell ${index + 1} has a line that would read back as a cell marker: "${line}". ` +
          `Indent it or change its start so the line doesn't begin with "# %%" (markdown lines must not begin with "%%").`,
      );
    }
  }
}
