// `nb status <file> [--json]`: one line per code cell, with its number, name, first line of code, freshness, latest
// run's status and the first line that run shows. It joins the notebook's session as `nb export` does, so it shows
// what a tab that joins now shows. It runs nothing, and a notebook that isn't open isn't opened, so its cells never ran.
// `--json` prints the same facts as one object per line, with null for those of a run that a cell never had. It adds
// each code cell's lines in the file, so an editor finds the cell under its cursor without reading markers. They are
// null when the file's code cells don't match the session's, as when a client's edit could not be saved.
import { readFile } from "node:fs/promises";
import { parse, type LineSpan } from "@nb/format";
import { asTerminal, joinStreams, type BlobHash, type Freshness, type Output, type RunStatus } from "@nb/protocol";
import { cantOpen, codeCells, latestRuns, openNotebook, write, type CodeCell } from "./run.ts";

/** Lines are cut to this many characters, as the first line of a value can be all of it. */
const LINE = 60;

/** What `--json` prints of a code cell. */
export interface CellStatus {
  readonly number: number;
  readonly name: string | null;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly firstLine: string;
  readonly freshness: Freshness | null;
  readonly status: RunStatus | "running" | null;
  readonly outputLine: string | null;
}

/** Print the state of each code cell. Resolves to the exit code. */
export async function statusCommand(file: string, json: boolean): Promise<number> {
  const { session, snapshot } = await openNotebook(file, "readonly");
  try {
    const runs = await latestRuns(session);
    const text = await readFile(file, "utf8").catch((err: Error) => {
      throw cantOpen(file, err);
    });
    const code = codeCells(snapshot.cells);
    const lines = codeLines(text, code);
    const cells: CellStatus[] = [];
    for (const [i, { id, number, name, source }] of code.entries()) {
      const run = runs.get(id);
      cells.push({
        number,
        name,
        startLine: lines?.[i]?.first ?? null,
        endLine: lines?.[i]?.last ?? null,
        firstLine: firstLine(source),
        freshness: run?.freshness ?? null,
        status: run === undefined ? null : (run.status ?? "running"),
        outputLine: run === undefined ? null : await outputLine(run.outputs, (hash) => session.blob(hash)),
      });
    }
    await write(process.stdout, json ? cells.map((cell) => `${JSON.stringify(cell)}\n`).join("") : table(cells.map(row)));
    return 0;
  } finally {
    session.close();
  }
}

/** The lines of each code cell in the file `text`, or null unless its code cells have the sources of `cells`, in order. */
export function codeLines(text: string, cells: readonly CodeCell[]): readonly LineSpan[] | null {
  const parsed = parse(text);
  const sources = parsed.cells.filter((c) => c.kind === "code").map((c) => c.source);
  if (sources.length !== cells.length || sources.some((source, i) => source !== cells[i]?.source)) return null;
  return parsed.spans.filter((_, i) => parsed.cells[i]?.kind === "code");
}

/** The first line that the outputs show, or "" if they show none. `blob` reads text too long for a message. */
export async function outputLine(outputs: readonly Output[], blob: (hash: BlobHash) => Promise<Uint8Array>): Promise<string> {
  for (const output of joinStreams(outputs)) {
    const line = firstLine(await shownText(output, blob));
    if (line !== "") return line;
  }
  return "";
}

// An error shows its last line, as the first is always "Traceback (most recent call last):".
async function shownText(output: Output, blob: (hash: BlobHash) => Promise<Uint8Array>): Promise<string> {
  if (output.kind === "stream") return asTerminal(output.text);
  if (output.kind === "error") return output.evalue === "" ? output.ename : `${output.ename}: ${output.evalue}`;
  const plain = output.data.find((d) => d.mime === "text/plain");
  // Only a figure has no text/plain: the kernel adds it to every value it shows.
  if (plain === undefined) return "Figure";
  return plain.text ?? new TextDecoder().decode(await blob(plain.blob));
}

/** The first line that isn't blank, trimmed and cut to `LINE` characters. */
function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  const chars = [...line];
  return chars.length > LINE ? `${chars.slice(0, LINE - 1).join("")}…` : line;
}

// A tab shows as one space, as the stop a terminal draws it to depends on where its column starts.
function row(cell: CellStatus): string[] {
  const values = [String(cell.number), cell.name ?? "", cell.firstLine, cell.freshness ?? "never run", cell.status ?? "", cell.outputLine ?? ""];
  return values.map((v) => v.replaceAll("\t", " "));
}

/** The rows in columns that line up in a terminal, two spaces apart. A column empty in every row is left out. */
function table(rows: readonly string[][]): string {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => Bun.stringWidth(r[i] ?? "")))) ?? [];
  const pad = (v: string, i: number): string => v + " ".repeat((widths[i] ?? 0) - Bun.stringWidth(v));
  return rows.map((r) => `${r.map(pad).filter((_, i) => widths[i] !== 0).join("  ").trimEnd()}\n`).join("");
}
