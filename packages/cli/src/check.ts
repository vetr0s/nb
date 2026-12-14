// `nb check <file>`: run a notebook's code cells from top to bottom in a fresh kernel, and compare
// what each shows with what it last showed in the live session. The exit code is 0 only if all show
// the same, so a cell without a finished live run counts as not the same. `skip` cells are left out
// and a cell that fails ends the check, as in `nb run`.
//
// The server starts a second session for this (`&fresh=1`). The live session keeps its variables
// and outputs, but both kernels have one project folder, so a cell that writes a file writes it again.
//
// Images, and text over 256 KiB, are compared by their hash, and so is all of a frame whose CSV
// holds only part of it, if the kernel could hash it quickly. A larger frame is compared by its
// CSV, shape and text. Other text is compared without what differs in each kernel: memory
// addresses (`<Axes object at 0x10a>`), the run numbers in warnings (`<run-3>:1:`), and where
// stream text is split into messages.
import { matchCells, type MatchCell } from "@nb/format";
import type { CellId, CellView, Output } from "@nb/protocol";
import { chooseCells, endSignals, latestRuns, openNotebook, ownLine, print, runCode, write } from "./run.ts";

/** Check the notebook. Resolves to the exit code. */
export async function checkCommand(file: string): Promise<number> {
  const live = await openNotebook(file, "readonly");
  const liveRuns = await latestRuns(live.session).finally(() => live.session.close());
  const { session, snapshot } = await openNotebook(file, "fresh");
  try {
    const liveIds = pairCells(live.snapshot.cells, snapshot.cells);
    const signals = endSignals();
    const cells = chooseCells(snapshot.cells, undefined);
    let same = 0;
    for (const { id, number } of cells) {
      const outputs: Output[] = [];
      const status = await runCode(session, { type: "run", cellIds: [id] }, `Cell ${number}: `, signals, async (output) => {
        outputs.push(output);
        if (output.kind === "error") await print(output, session);
      });
      if (status !== "ok") {
        console.error(ownLine(`Cell ${number} ${status === "error" ? "failed in a fresh kernel. Fix it, then check again" : "was interrupted"}. No cell after it was checked.`));
        return 1;
      }
      const before = liveRuns.get(liveIds.get(id) ?? "");
      const isSame = before?.status === "ok" && sameOutputs(before.outputs, outputs);
      if (isSame) same += 1;
      const said = before?.status === undefined ? "no finished run in the live session to compare with" : `${isSame ? "same" : "different"} output`;
      await write(process.stdout, `Cell ${number}: ${said}\n`);
    }
    await write(process.stdout, `${same} of ${cells.length} code cells match the live session.\n`);
    if (same === cells.length) return 0;
    console.error(ownLine(`Run "nb run ${file}", then check again. A cell that still differs shows something that isn't in the notebook, such as a variable of a deleted cell, a random number or the time.`));
    return 1;
  } finally {
    session.close();
  }
}

/**
 * The live session's id of each cell in the fresh one, whose ids are its own. Their cells differ if
 * the file has just changed, or if an edit made in the live session can't be saved.
 */
export function pairCells(live: readonly CellView[], fresh: readonly CellView[]): Map<CellId, CellId> {
  const ids = new Map<CellId, CellId>();
  for (const match of matchCells(live.map(toMatch), fresh.map(toMatch))) {
    if (match.status === "added" || match.status === "removed") continue;
    const [old, cell] = [live[match.oldIndex], fresh[match.newIndex]];
    if (old !== undefined && cell !== undefined) ids.set(cell.id, old.id);
  }
  return ids;
}

// Not with the blank end of the source: saving adds a newline that a client's edit may lack.
function toMatch({ kind, source }: CellView): MatchCell {
  return { hash: `${kind}\n${source.trimEnd()}`, source };
}

/** Whether two runs showed the same. */
export function sameOutputs(a: readonly Output[], b: readonly Output[]): boolean {
  return Bun.deepEquals(comparable(a), comparable(b));
}

/** Outputs without what differs in each kernel. */
function comparable(outputs: readonly Output[]): Output[] {
  const joined: Output[] = [];
  for (const output of outputs) {
    const last = joined.at(-1);
    if (output.kind === "stream" && last?.kind === "stream" && last.name === output.name) joined[joined.length - 1] = { ...last, text: last.text + output.text };
    else joined.push(output);
  }
  return joined.map((output) => {
    if (output.kind === "stream") return { ...output, text: steady(output.text) };
    if (output.kind === "error") return output;
    return { ...output, data: output.data.map((d) => (d.text === undefined ? d : { ...d, text: steady(d.text) })) };
  });
}

function steady(text: string): string {
  // The live text was in SQLite, which stores a lone surrogate as U+FFFD.
  return text.toWellFormed().replace(/\bat 0x[0-9a-f]+/gi, "at 0x").replace(/<run-\d+>/g, "<run->");
}
