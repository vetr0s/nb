import { describe, expect, test } from "bun:test";
import type { Freshness } from "@nb/protocol";
import { computeFreshness, type FreshnessCell } from "../src/session/freshness.ts";

// Shorthand: [id, kind, current hash, run seq, run hash, changedAt, orderedAt, inputsChangedAt].
// No run when seq is undefined; the run hash defaults to the current hash.
type Row = [string, "code" | "md", string, number?, string?, number?, number?, number?];

function cells(rows: Row[]): FreshnessCell[] {
  return rows.map(([id, kind, hash, seq, runHash, changedAt, orderedAt, inputsChangedAt]) => ({
    id,
    kind,
    hash,
    ...(seq === undefined ? {} : { run: { seq, hash: runHash ?? hash } }),
    ...(changedAt === undefined ? {} : { changedAt }),
    ...(orderedAt === undefined ? {} : { orderedAt }),
    ...(inputsChangedAt === undefined ? {} : { inputsChangedAt }),
  }));
}

const u = undefined;
// The fourth entry, if any, is when the kernel was last lost.
const table: [string, Row[], Freshness[], number?][] = [
  ["nothing ran yet: nothing to show", [["a", "code", "h1"], ["b", "code", "h2"]], ["fresh", "fresh"]],
  ["ran top to bottom", [["a", "code", "h1", 1], ["b", "code", "h2", 2]], ["fresh", "fresh"]],
  ["edited since its run: stale, and order below", [["a", "code", "h1-new", 1, "h1", 2], ["b", "code", "h2", 2]], ["stale", "order"]],
  ["a cell above re-ran after it: order", [["a", "code", "h1", 3], ["b", "code", "h2", 2]], ["fresh", "order"]],
  ["order reaches every cell below", [["a", "code", "h1", 5], ["b", "code", "h2", 2], ["c", "code", "h3", 3]], ["fresh", "order", "order"]],
  ["a cell that ran after the change is fresh again", [["a", "code", "h1", 3, u, 2], ["b", "code", "h2", 4]], ["fresh", "fresh"]],
  ["stale wins over order", [["a", "code", "h1", 3], ["b", "code", "h2-new", 2, "h2"]], ["fresh", "stale"]],
  ["a cell inserted above a run marks it order", [["new", "code", "h0", u, u, 2], ["b", "code", "h2", 2]], ["fresh", "order"]],
  ["fresh session: running only a later cell is fresh", [["a", "code", "h1"], ["b", "code", "h2"], ["c", "code", "h3", 1]], ["fresh", "fresh", "fresh"]],
  ["cells above running earlier don't matter", [["a", "code", "h1", 1], ["b", "code", "h2", 7], ["c", "code", "h3", 8]], ["fresh", "fresh", "fresh"]],
  ["moved below a later run: order", [["b", "code", "h2", 4], ["a", "code", "h1", 2]], ["fresh", "order"]],
  ["markdown is always fresh and never marks", [["m", "md", "hm", u, u, 5], ["a", "code", "h1", 1]], ["fresh", "fresh"]],
  ["an edit above, then edited back: still order", [["a", "code", "h1", 1, u, 3], ["b", "code", "h2", 2]], ["fresh", "order"]],
  ["a cell above deleted after it ran: order", [["a", "code", "h1", 1], ["c", "code", "h3", 3, u, u, 3]], ["fresh", "order"]],
  ["an input file changed after its run: stale, and stale below", [["a", "code", "h1", 1, u, u, u, 2], ["b", "code", "h2", 2]], ["stale", "stale"]],
  ["cells that ran after the input changed stay fresh", [["a", "code", "h1", 3, u, u, u, 2], ["b", "code", "h2", 4]], ["fresh", "fresh"]],
  ["an input change below doesn't reach up", [["a", "code", "h1", 1], ["b", "code", "h2", 2, u, u, u, 2]], ["fresh", "stale"]],
  ["a deletion before it ran doesn't matter", [["a", "code", "h1", 1], ["c", "code", "h3", 4, u, u, 3]], ["fresh", "fresh"]],
  ["the kernel was lost after its runs: order, the first cell too", [["a", "code", "h1", 1], ["m", "md", "hm"], ["b", "code", "h2", 2]], ["order", "fresh", "order"], 2],
  ["a run after the kernel was lost is fresh, as in a fresh session", [["a", "code", "h1", 1], ["b", "code", "h2", 3]], ["order", "fresh"], 2],
  ["stale wins over a lost kernel", [["a", "code", "h1-new", 1, "h1"]], ["stale"], 1],
  ["a cell with no output stays fresh when the kernel is lost", [["a", "code", "h1"]], ["fresh"], 1],
];

describe("freshness rules", () => {
  for (const [name, rows, expected, kernelLostAt] of table) {
    test(name, () => {
      const states = computeFreshness(cells(rows), kernelLostAt);
      expect(rows.map(([id]) => states.get(id))).toEqual(expected);
    });
  }
});
