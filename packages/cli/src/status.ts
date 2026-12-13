// `nb status <file> [--json]`: one line per code cell, with its number, name, first line of code, freshness, latest
// run's status and the first line that run shows. It joins the notebook's session as `nb export` does, so it shows
// what a tab that joins now shows. It runs nothing, and a notebook that isn't open isn't opened, so its cells never ran.
// `--json` prints the same facts as one object per line, with null for those of a run that a cell never had.
import { asTerminal, joinStreams, type BlobHash, type Freshness, type Output, type RunStatus } from "@nb/protocol";
import { codeCells, latestRuns, openNotebook, write } from "./run.ts";

/** Lines are cut to this many characters, as the first line of a value can be all of it. */
const LINE = 60;

/** What `--json` prints of a code cell. */
export interface CellStatus {
  readonly number: number;
  readonly name: string | null;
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
    const cells: CellStatus[] = [];
    for (const { id, number, name, source } of codeCells(snapshot.cells)) {
      const run = runs.get(id);
      cells.push({
        number,
        name,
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
