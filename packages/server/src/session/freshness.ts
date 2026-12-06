// Freshness replaces execution counts (docs/brief.md, "Freshness"). Pure
// rules over the document; the session feeds them and broadcasts changes.
//
// For a code cell whose output came from run `run` (sequence number `seq`,
// code hash `hash`):
// - stale: the cell's current hash differs from the hash its output came from.
// - order: some code cell above it is newer than its output: that cell ran
//   after it (a higher seq), changed since its own run (it is stale), or has
//   never run (it was added above).
// - fresh: neither, or the cell has no output at all (nothing to show).
// stale wins over order. Markdown cells are always fresh.
import type { CellId, Freshness } from "@nb/protocol";

export interface FreshnessCell {
  readonly id: CellId;
  readonly kind: "code" | "md";
  /** The cell's current content hash. */
  readonly hash: string;
  /** The run its shown output came from, if any. */
  readonly run?: { readonly seq: number; readonly hash: string };
}

export function computeFreshness(cells: readonly FreshnessCell[]): Map<CellId, Freshness> {
  const states = new Map<CellId, Freshness>();
  // Over the code cells above: the highest run seq, and whether any is
  // stale or never ran (Infinity: newer than any output).
  let newestAbove = -Infinity;
  for (const cell of cells) {
    if (cell.kind !== "code") {
      states.set(cell.id, "fresh");
      continue;
    }
    const run = cell.run;
    if (run === undefined) states.set(cell.id, "fresh");
    else if (run.hash !== cell.hash) states.set(cell.id, "stale");
    else states.set(cell.id, newestAbove > run.seq ? "order" : "fresh");
    const newest = run === undefined || run.hash !== cell.hash ? Infinity : run.seq;
    newestAbove = Math.max(newestAbove, newest);
  }
  return states;
}
