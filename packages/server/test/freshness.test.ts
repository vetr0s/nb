import { describe, expect, test } from "bun:test";
import type { Freshness } from "@nb/protocol";
import { computeFreshness, type FreshnessCell } from "../src/session/freshness.ts";

// Shorthand: [id, kind, current hash, run seq, run hash] (no run when seq is omitted).
type Row = [string, "code" | "md", string, number?, string?];

function cells(rows: Row[]): FreshnessCell[] {
  return rows.map(([id, kind, hash, seq, runHash]) =>
    seq === undefined ? { id, kind, hash } : { id, kind, hash, run: { seq, hash: runHash ?? hash } },
  );
}

const table: [string, Row[], Freshness[]][] = [
  ["nothing ran yet: nothing to show", [["a", "code", "h1"], ["b", "code", "h2"]], ["fresh", "fresh"]],
  ["ran top to bottom", [["a", "code", "h1", 1], ["b", "code", "h2", 2]], ["fresh", "fresh"]],
  ["edited since its run: stale", [["a", "code", "h1-new", 1, "h1"], ["b", "code", "h2", 2]], ["stale", "order"]],
  ["a cell above re-ran after it: order", [["a", "code", "h1", 3], ["b", "code", "h2", 2]], ["fresh", "order"]],
  ["order reaches every cell below", [["a", "code", "h1", 5], ["b", "code", "h2", 2], ["c", "code", "h3", 3]], ["fresh", "order", "order"]],
  ["a cell that ran after the change is fresh again", [["a", "code", "h1", 3], ["b", "code", "h2", 4]], ["fresh", "fresh"]],
  ["stale wins over order", [["a", "code", "h1", 3], ["b", "code", "h2-new", 2, "h2"]], ["fresh", "stale"]],
  ["a new cell above a run marks it order", [["new", "code", "h0"], ["b", "code", "h2", 2]], ["fresh", "order"]],
  ["cells above running earlier don't matter", [["a", "code", "h1", 1], ["b", "code", "h2", 7], ["c", "code", "h3", 8]], ["fresh", "fresh", "fresh"]],
  ["moved below a later run: order", [["b", "code", "h2", 4], ["a", "code", "h1", 2]], ["fresh", "order"]],
  ["markdown is always fresh and never marks", [["m", "md", "hm"], ["a", "code", "h1", 1]], ["fresh", "fresh"]],
  ["a stale cell marks cells below even if they ran later", [["a", "code", "h1-new", 1, "h1"], ["b", "code", "h2", 9]], ["stale", "order"]],
];

describe("freshness rules", () => {
  for (const [name, rows, expected] of table) {
    test(name, () => {
      const states = computeFreshness(cells(rows));
      expect(rows.map(([id]) => states.get(id))).toEqual(expected);
    });
  }
});
