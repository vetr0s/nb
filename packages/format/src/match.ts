// Match the cells of a reparsed file to the cells it had before, so a cell
// keeps its identity (and its outputs) across an external edit
// (docs/brief.md, "Cell identity and external edits").
//
// The caller supplies each cell's content hash, so this module stays pure and
// free of any hashing library; the server hashes what it stores in SQLite.
// Three passes, each only over cells the earlier passes left unpaired:
//
// 1. Exact: a new cell pairs with an old cell of the same hash ("kept").
//    Duplicates pair in order: the k-th copy in the new file with the k-th
//    copy in the old one.
// 2. Similarity: pairs at most WINDOW places apart whose sources are at least
//    SIMILAR alike (bigram Dice coefficient) become "edited", best pairs
//    first, ties to the closer index. This finds an edited cell even when
//    cells were inserted around it. Scoring every pair instead took seconds on
//    a 300-cell notebook with every cell edited, and grows with its square.
// 3. Position: a cell rewritten beyond recognition still sits in the same gap
//    between paired cells. Cells in the same gap pair up in order ("edited").
//
// Whatever is left is "added" (new) or "removed" (old).

/** What matching needs from a cell: its content hash and its source. */
export interface MatchCell {
  readonly hash: string;
  readonly source: string;
}

/** One entry per new cell (in new order), then one per removed old cell. */
export type CellMatch =
  | { readonly status: "kept"; readonly oldIndex: number; readonly newIndex: number; readonly hash: string }
  | {
      readonly status: "edited";
      readonly oldIndex: number;
      readonly newIndex: number;
      readonly oldHash: string;
      readonly newHash: string;
    }
  | { readonly status: "added"; readonly newIndex: number; readonly hash: string }
  | { readonly status: "removed"; readonly oldIndex: number; readonly hash: string };

/** Minimum similarity (0..1) for pass 2 to call two sources the same cell. */
export const SIMILAR = 0.5;

/** How many places apart in old and new order pass 2 still compares two cells. */
export const WINDOW = 20;

export function matchCells(before: readonly MatchCell[], after: readonly MatchCell[]): CellMatch[] {
  // partner[j] is the old index paired with new cell j, or -1.
  const partner: number[] = after.map(() => -1);
  const taken: boolean[] = before.map(() => false);
  const edited: boolean[] = after.map(() => false);
  const pair = (i: number, j: number, isEdit: boolean): void => {
    partner[j] = i;
    taken[i] = true;
    edited[j] = isEdit;
  };

  // 1. Exact hashes, duplicates in order.
  const byHash = new Map<string, number[]>();
  before.forEach((cell, i) => {
    const list = byHash.get(cell.hash);
    if (list === undefined) byHash.set(cell.hash, [i]);
    else list.push(i);
  });
  after.forEach((cell, j) => {
    const i = byHash.get(cell.hash)?.shift();
    if (i !== undefined) pair(i, j, false);
  });

  // 2. Similar sources at most WINDOW places apart, best first.
  const oldBigrams = before.map((old, i) => (taken[i] ? undefined : bigrams(old.source)));
  const candidates: { i: number; j: number; score: number }[] = [];
  after.forEach((cell, j) => {
    if (partner[j] !== -1) return;
    const cellBigrams = bigrams(cell.source);
    for (let i = Math.max(0, j - WINDOW); i <= Math.min(before.length - 1, j + WINDOW); i++) {
      const old = oldBigrams[i];
      if (old === undefined) continue;
      const score = dice(before[i]!.source, old, cell.source, cellBigrams);
      if (score >= SIMILAR) candidates.push({ i, j, score });
    }
  });
  candidates.sort((a, b) => b.score - a.score || Math.abs(a.i - a.j) - Math.abs(b.i - b.j) || a.j - b.j || a.i - b.i);
  for (const { i, j } of candidates) {
    if (partner[j] === -1 && !taken[i]) pair(i, j, true);
  }

  // 3. Same gap. A gap is named by the old index of the paired cell above it
  //    (-1 at the top): for an old cell that's the nearest paired old cell,
  //    for a new cell it's the partner of the nearest paired new cell.
  const oldGaps = new Map<number, number[]>();
  let gap = -1;
  before.forEach((_, i) => {
    if (taken[i]) gap = i;
    else {
      const list = oldGaps.get(gap);
      if (list === undefined) oldGaps.set(gap, [i]);
      else list.push(i);
    }
  });
  gap = -1;
  after.forEach((_, j) => {
    const i = partner[j] ?? -1;
    if (i !== -1) {
      gap = i;
      return;
    }
    const free = oldGaps.get(gap)?.shift();
    if (free !== undefined) pair(free, j, true);
  });

  const matches: CellMatch[] = after.map((cell, j): CellMatch => {
    const i = partner[j] ?? -1;
    const old = before[i];
    if (old === undefined) return { status: "added", newIndex: j, hash: cell.hash };
    if (!edited[j]) return { status: "kept", oldIndex: i, newIndex: j, hash: cell.hash };
    return { status: "edited", oldIndex: i, newIndex: j, oldHash: old.hash, newHash: cell.hash };
  });
  before.forEach((cell, i) => {
    if (!taken[i]) matches.push({ status: "removed", oldIndex: i, hash: cell.hash });
  });
  return matches;
}

/**
 * Sørensen–Dice coefficient over character bigrams, from 0 (nothing shared)
 * to 1 (same bigrams). Sources too short to have a bigram score 1 only when
 * equal.
 */
export function similarity(a: string, b: string): number {
  return dice(a, bigrams(a), b, bigrams(b));
}

/** A source's bigrams as sorted UTF-16 code unit pairs, so two sources compare in one merge. */
function bigrams(source: string): Uint32Array {
  const pairs = new Uint32Array(Math.max(0, source.length - 1));
  for (let k = 0; k < pairs.length; k++) pairs[k] = source.charCodeAt(k) * 0x10000 + source.charCodeAt(k + 1);
  return pairs.sort();
}

function dice(a: string, aBigrams: Uint32Array, b: string, bBigrams: Uint32Array): number {
  if (aBigrams.length === 0 || bBigrams.length === 0) return a === b ? 1 : 0;
  let shared = 0;
  for (let p = 0, q = 0; p < aBigrams.length && q < bBigrams.length; ) {
    const x = aBigrams[p]!;
    const y = bBigrams[q]!;
    if (x === y) {
      shared++;
      p++;
      q++;
    } else if (x < y) p++;
    else q++;
  }
  return (2 * shared) / (aBigrams.length + bBigrams.length);
}
