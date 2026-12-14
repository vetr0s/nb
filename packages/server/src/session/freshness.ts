// Freshness replaces execution counts (docs/brief.md, "Freshness"). Pure
// rules over the document; the session feeds them and broadcasts changes.
//
// Time is measured in run sequence numbers. The session stamps a change with
// the newest seq issued so far ("clock"), so `stamp >= run.seq` means the
// change happened after that run started.
//
// For a code cell whose shown output came from run `run` ({seq, hash}):
// - stale: the cell's current hash differs from the hash its output came from,
//   or a file it read changed after its run (`inputsChangedAt`), or that
//   happened to a code cell above it (input changes mark the cells below too).
// - order: a code cell above it ran after it (a higher seq), or was changed
//   (edited, inserted, added by an outside edit) at or after its run, or a
//   cell above it that had run was deleted at or after its run (`orderedAt`), or the kernel
//   was lost at or after its run (`kernelLostAt`): restarted, crashed,
//   stopped when idle, or left behind by a server restart. The state that
//   output came from is gone, so the first cell's output is marked too.
// - fresh: neither, or the cell has no output (nothing to show).
// stale wins over order. Markdown cells are always fresh and never mark
// others. Cells as loaded from the file carry no change stamp, so opening a
// notebook and running one cell doesn't mark it. A run after a lost kernel is
// judged the same way: cells above it that haven't run since don't mark it.
import type { CellId, Freshness } from "@nb/protocol";

export interface FreshnessCell {
  readonly id: CellId;
  readonly kind: "code" | "md";
  /** The cell's current content hash. */
  readonly hash: string;
  /** The run its shown output came from, if any. */
  readonly run?: { readonly seq: number; readonly hash: string };
  /** When the cell itself was last changed; absent if unchanged since the file was loaded. */
  readonly changedAt?: number;
  /** When a cell above it that had run was last deleted; absent if none was. */
  readonly orderedAt?: number;
  /** When a file this cell read last changed; absent if none did. */
  readonly inputsChangedAt?: number;
}

/** `kernelLostAt` is when the kernel was last lost; leave it out if it never was. */
export function computeFreshness(cells: readonly FreshnessCell[], kernelLostAt = -Infinity): Map<CellId, Freshness> {
  const states = new Map<CellId, Freshness>();
  let latestRunAbove = -Infinity; // highest run seq of the code cells above
  let latestChangeAbove = -Infinity; // latest change stamp of the code cells above
  let latestInputChange = -Infinity; // latest input-file change of this cell or one above
  for (const cell of cells) {
    if (cell.kind !== "code") {
      states.set(cell.id, "fresh");
      continue;
    }
    const run = cell.run;
    latestInputChange = Math.max(latestInputChange, cell.inputsChangedAt ?? -Infinity);
    if (run === undefined) states.set(cell.id, "fresh");
    else if (run.hash !== cell.hash || latestInputChange >= run.seq) states.set(cell.id, "stale");
    else {
      const newer =
        latestRunAbove > run.seq ||
        latestChangeAbove >= run.seq ||
        (cell.orderedAt ?? -Infinity) >= run.seq ||
        kernelLostAt >= run.seq;
      states.set(cell.id, newer ? "order" : "fresh");
    }
    if (run !== undefined) latestRunAbove = Math.max(latestRunAbove, run.seq);
    if (cell.changedAt !== undefined) latestChangeAbove = Math.max(latestChangeAbove, cell.changedAt);
  }
  return states;
}
