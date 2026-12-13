// `nb out <file> <cell> [--to <path>]`: print a cell's latest outputs as `nb run` printed them, or write one to a file.
// It joins the notebook's session read-only, as `nb status` does, so it runs nothing, and in a notebook that isn't open
// every cell has never run. It exits 0 whatever the run's status, as the outputs were shown.
// With --to, it writes the bytes of the last output of the path's type, as a pin takes the last figure. A cell that is
// still running has no last output yet, so --to refuses it, and without --to a notice follows its outputs so far.
import { writeFile } from "node:fs/promises";
import { extname } from "node:path";
import { CSV_COLUMNS, CSV_ROWS, csvCut, FRAME_SHAPE, type Output, type OutputData } from "@nb/protocol";
import { chooseCells, latestRuns, openNotebook, ownLine, print, write } from "./run.ts";

/** The types --to writes, by the extension that names them. */
const TYPES = new Map([
  ["png", "image/png"],
  ["svg", "image/svg+xml"],
  ["csv", "text/csv"],
  ["html", "text/html"],
]);

/** Print the cell's latest outputs, or write the one that `to`'s extension names. Resolves to the exit code. */
export async function outCommand(file: string, cell: string, to: string | undefined): Promise<number> {
  const type = to === undefined ? "" : extname(to).slice(1).toLowerCase();
  const mime = TYPES.get(type);
  if (to !== undefined && mime === undefined) throw new Error("--to takes a path that ends in .png, .svg, .csv or .html.");
  const { session, snapshot } = await openNotebook(file, "readonly");
  try {
    const { id, number } = chooseCells(snapshot.cells, cell)[0]!; // one, given a cell
    const run = (await latestRuns(session)).get(id);
    if (run === undefined) throw new Error(`Cell ${number} has never run. Run it first, as with nb run ${file} --cell ${number}.`);
    if (to === undefined || mime === undefined) {
      for (const output of run.outputs) await print(output, session);
      if (run.status === undefined) await write(process.stderr, `${ownLine(`Cell ${number} is still running. It may show more when it ends.`)}\n`);
      return 0;
    }
    if (run.status === undefined) throw new Error(`Cell ${number} is still running. Try again when it ends.`);
    const outputs = run.outputs.map(dataOf);
    const shown = outputs.findLast((data) => data.some((d) => d.mime === mime));
    const found = shown?.find((d) => d.mime === mime);
    if (shown === undefined || found === undefined) throw new Error(`Cell ${number} has no ${type} output${typesOf(outputs.flat(), file, cell)}`);
    const bytes = found.text === undefined ? await session.blob(found.blob) : new TextEncoder().encode(found.text);
    await writeFile(to, bytes).catch((err: Error) => {
      throw new Error(`${to} could not be written (${err.message}). Check the path, then try again.`);
    });
    const cut = csvCut(shown);
    if (mime === "text/csv" && (cut.rows || cut.columns)) {
      const shape = shown.find((d) => d.mime === FRAME_SHAPE)?.text;
      const advice = `To write all of it, add pin=<path>.csv to the cell's # %% line, then run the cell.`;
      await write(process.stderr, `${ownLine(`${to} holds at most the first ${CSV_ROWS} rows and ${CSV_COLUMNS} columns of a ${shape} frame. ${advice}`)}\n`);
    }
    return 0;
  } finally {
    session.close();
  }
}

function dataOf(output: Output): readonly OutputData[] {
  return output.kind === "display" || output.kind === "result" ? output.data : [];
}

/** The end of the message for a type the cell lacks: the types it has, and what to do. */
function typesOf(data: readonly OutputData[], file: string, cell: string): string {
  const types = [...TYPES].flatMap(([type, mime]) => (data.some((d) => d.mime === mime) ? type : []));
  if (types.length === 0) return `, nor any image, table or HTML to write. Run nb out ${file} ${cell} to print what it shows.`;
  return `. It has ${types.join(", ")}. Give --to a path that ends in one of them.`;
}
