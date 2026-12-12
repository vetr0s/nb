import { describe, expect, test } from "bun:test";
import { WINDOW, matchCells, parse, similarity, type CellMatch, type MatchCell } from "../src/index.ts";

// Cells are written as their sources; the test hash is the source itself,
// which is what a content hash distinguishes.
function cells(...sources: string[]): MatchCell[] {
  return sources.map((source) => ({ hash: source, source }));
}
const kept = (oldIndex: number, newIndex: number, hash: string): CellMatch => ({ status: "kept", oldIndex, newIndex, hash });
const edited = (oldIndex: number, newIndex: number, oldHash: string, newHash: string): CellMatch => ({
  status: "edited",
  oldIndex,
  newIndex,
  oldHash,
  newHash,
});
const added = (newIndex: number, hash: string): CellMatch => ({ status: "added", newIndex, hash });
const removed = (oldIndex: number, hash: string): CellMatch => ({ status: "removed", oldIndex, hash });

const A = "import pandas as pd\n";
const B = 'df = pd.read_csv("iris.csv")\n';
const C = "df.describe()\n";
const D = "df.plot()\n";

describe("matchCells", () => {
  test("unchanged cells are kept", () => {
    expect(matchCells(cells(A, B, C), cells(A, B, C))).toEqual([kept(0, 0, A), kept(1, 1, B), kept(2, 2, C)]);
  });

  test("reorder keeps every cell", () => {
    expect(matchCells(cells(A, B, C), cells(C, A, B))).toEqual([kept(2, 0, C), kept(0, 1, A), kept(1, 2, B)]);
  });

  test("edit in place", () => {
    const B2 = 'df = pd.read_csv("iris.csv", sep=";")\n';
    expect(matchCells(cells(A, B, C), cells(A, B2, C))).toEqual([kept(0, 0, A), edited(1, 1, B, B2), kept(2, 2, C)]);
  });

  test("a cell rewritten beyond recognition in the same place is still an edit", () => {
    const X = "print(42)\n";
    expect(similarity(B, X)).toBeLessThan(0.5);
    expect(matchCells(cells(A, B, C), cells(A, X, C))).toEqual([kept(0, 0, A), edited(1, 1, B, X), kept(2, 2, C)]);
  });

  test("insert", () => {
    expect(matchCells(cells(A, C), cells(A, B, C))).toEqual([kept(0, 0, A), added(1, B), kept(1, 2, C)]);
  });

  test("insert at the top and at the end", () => {
    expect(matchCells(cells(B), cells(A, B, C))).toEqual([added(0, A), kept(0, 1, B), added(2, C)]);
  });

  test("delete", () => {
    expect(matchCells(cells(A, B, C), cells(A, C))).toEqual([kept(0, 0, A), kept(2, 1, C), removed(1, B)]);
  });

  test("insert next to an edited cell pairs the edit by similarity, not position", () => {
    const B2 = 'df = pd.read_csv("iris2.csv")\n';
    expect(matchCells(cells(A, B, C), cells(A, D, B2, C))).toEqual([
      kept(0, 0, A),
      added(1, D),
      edited(1, 2, B, B2),
      kept(2, 3, C),
    ]);
  });

  test("a delete in one gap and an insert in another are not an edit", () => {
    expect(matchCells(cells(A, B, C), cells(A, C, "plt.show()\n"))).toEqual([
      kept(0, 0, A),
      kept(2, 1, C),
      added(2, "plt.show()\n"),
      removed(1, B),
    ]);
  });

  test("moved and edited", () => {
    const C2 = "df.describe(include='all')\n";
    expect(matchCells(cells(A, B, C), cells(C2, A, B))).toEqual([edited(2, 0, C, C2), kept(0, 1, A), kept(1, 2, B)]);
  });

  test("duplicate cells pair in order", () => {
    expect(matchCells(cells(A, D, B, D), cells(A, D, B, D))).toEqual([
      kept(0, 0, A),
      kept(1, 1, D),
      kept(2, 2, B),
      kept(3, 3, D),
    ]);
    // One copy deleted: the first new copy takes the first old one.
    expect(matchCells(cells(D, A, D), cells(A, D))).toEqual([kept(1, 0, A), kept(0, 1, D), removed(2, D)]);
    // A copy added.
    expect(matchCells(cells(A, D), cells(A, D, D))).toEqual([kept(0, 0, A), kept(1, 1, D), added(2, D)]);
  });

  test("an edited duplicate leaves the other copy kept", () => {
    const D2 = "df.plot(kind='bar')\n";
    expect(matchCells(cells(D, A, D), cells(D, A, D2))).toEqual([kept(0, 0, D), kept(1, 1, A), edited(2, 2, D, D2)]);
  });

  test("empty notebooks", () => {
    expect(matchCells([], [])).toEqual([]);
    expect(matchCells([], cells(A))).toEqual([added(0, A)]);
    expect(matchCells(cells(A), [])).toEqual([removed(0, A)]);
  });

  test("everything replaced pairs by position", () => {
    expect(matchCells(cells("a = 1\n", "b = 2\n"), cells("print('x')\n"))).toEqual([
      edited(0, 0, "a = 1\n", "print('x')\n"),
      removed(1, "b = 2\n"),
    ]);
  });

  test("the best similarity wins when two old cells look alike", () => {
    const old = cells("x = load('a.csv')\n", "x = load('b.csv')\n");
    const now = cells("x = load('b.csv', n=1)\n");
    expect(matchCells(old, now)).toEqual([
      edited(1, 0, "x = load('b.csv')\n", "x = load('b.csv', n=1)\n"),
      removed(0, "x = load('a.csv')\n"),
    ]);
  });

  test("works on parsed notebooks after an external edit", () => {
    const hashOf = (text: string): MatchCell[] =>
      parse(text).cells.map((c) => ({ hash: `${c.kind}:${c.source}`, source: c.source }));
    const before = "# %% [md]\n# Iris\n\n# %%\nimport pandas as pd\n\n# %%\ndf = pd.read_csv('iris.csv')\n";
    const after = "# %% [md]\n# Iris\n\n# %%\ndf = pd.read_csv('iris.csv', n=5)\n\n# %%\nimport pandas as pd\n";
    expect(matchCells(hashOf(before), hashOf(after)).map((m) => [m.status, "oldIndex" in m ? m.oldIndex : null])).toEqual([
      ["kept", 0],
      ["edited", 2],
      ["kept", 1],
    ]);
  });

  test(`an edited cell is paired only if it moved at most WINDOW (${WINDOW}) places`, () => {
    const B2 = 'df = pd.read_csv("iris2.csv")\n';
    const fillers = (n: number): string[] => Array.from({ length: n }, (_, k) => `x${k} = ${k}\n`);
    const near = fillers(WINDOW);
    expect(matchCells(cells(B, ...near), cells(...near, B2)).at(-1)).toEqual(edited(0, WINDOW, B, B2));
    expect(matchCells(cells(...near, B), cells(B2, ...near))[0]).toEqual(edited(WINDOW, 0, B, B2));
    const far = fillers(WINDOW + 1);
    expect(matchCells(cells(B, ...far), cells(...far, B2)).slice(-2)).toEqual([added(WINDOW + 1, B2), removed(0, B)]);
    expect(matchCells(cells(...far, B), cells(B2, ...far))[0]).toEqual(added(0, B2));
  });

  test("more than WINDOW cells inserted or deleted next to an edited cell", () => {
    const B2 = 'df = pd.read_csv("iris2.csv")\n';
    const block = Array.from({ length: WINDOW + 5 }, (_, k) => `n${k} = load(${k})\n`);
    const other = block.map((source) => `m${source}`);
    const n = block.length;
    const addedAt = (from: number, sources: string[]): CellMatch[] => sources.map((s, k) => added(from + k, s));
    const removedAt = (from: number, sources: string[]): CellMatch[] => sources.map((s, k) => removed(from + k, s));
    expect(matchCells(cells(A, B, C), cells(A, ...block, B2, C))).toEqual([
      kept(0, 0, A),
      ...addedAt(1, block),
      edited(1, n + 1, B, B2),
      kept(2, n + 2, C),
    ]);
    expect(matchCells(cells(A, B, C), cells(A, B2, ...block, C))).toEqual([
      kept(0, 0, A),
      edited(1, 1, B, B2),
      ...addedAt(2, block),
      kept(2, n + 2, C),
    ]);
    expect(matchCells(cells(A, ...block, B, C), cells(A, B2, C))).toEqual([
      kept(0, 0, A),
      edited(n + 1, 1, B, B2),
      kept(n + 2, 2, C),
      ...removedAt(1, block),
    ]);
    expect(matchCells(cells(A, ...block, B, ...other, C), cells(A, B2, C))).toEqual([
      kept(0, 0, A),
      edited(n + 1, 1, B, B2),
      kept(2 * n + 2, 2, C),
      ...removedAt(1, block),
      ...removedAt(n + 2, other),
    ]);
  });

  test("every cell edited and more than WINDOW cells pasted above them", () => {
    const source = (k: number, name: string): string => `${name}_${k} = ${name}["col_${k}"].mean()\n`;
    const pasted = Array.from({ length: WINDOW + 5 }, (_, k) => `plt.plot(${k})\n`);
    const old = cells(...Array.from({ length: 60 }, (_, k) => source(k, "df")));
    const now = cells(...pasted, ...Array.from({ length: 60 }, (_, k) => source(k, "data")));
    expect(matchCells(old, now)).toEqual([
      ...pasted.map((s, k) => added(k, s)),
      ...old.map((cell, k) => edited(k, pasted.length + k, cell.hash, source(k, "data"))),
    ]);
  });

  test("a 300-cell notebook with every cell edited matches in under 300 ms", () => {
    const source = (k: number, value: number): string =>
      Array.from({ length: 16 }, (_, line) => `result_${k}_${line} = compute(df["col_${k}"], window=${line}) + ${value}\n`).join("");
    const old = Array.from({ length: 300 }, (_, k) => ({ hash: `old${k}`, source: source(k, 1) }));
    const now = Array.from({ length: 300 }, (_, k) => ({ hash: `new${k}`, source: source(k, 2) }));
    const started = performance.now();
    const result = matchCells(old, now);
    const took = performance.now() - started;
    expect(result).toEqual(now.map((cell, k) => edited(k, k, `old${k}`, cell.hash)));
    // 35 ms on a Mac. Scoring every pair takes 0.2 s here, and over 2 s at 1000 cells.
    expect(took).toBeLessThan(300);
  });

  test("every old and new cell appears exactly once", () => {
    let seed = 3;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pool = [A, B, C, D, "x = 1\n", "x = 2\n", ""];
    const pick = (): MatchCell[] => cells(...Array.from({ length: Math.floor(random() * 6) }, () => pool[Math.floor(random() * pool.length)] ?? ""));
    for (let n = 0; n < 500; n++) {
      const old = pick();
      const now = pick();
      const result = matchCells(old, now);
      const olds = result.flatMap((m) => ("oldIndex" in m ? [m.oldIndex] : [])).sort((a, b) => a - b);
      const news = result.flatMap((m) => ("newIndex" in m ? [m.newIndex] : []));
      expect(olds).toEqual(old.map((_, i) => i));
      expect(news).toEqual(now.map((_, j) => j));
      for (const m of result) {
        if (m.status === "kept") expect(old[m.oldIndex]?.hash).toBe(now[m.newIndex]?.hash ?? "");
      }
    }
  });
});

describe("similarity", () => {
  test("ranges from 0 to 1", () => {
    expect(similarity("abc", "abc")).toBe(1);
    expect(similarity("abc", "xyz")).toBe(0);
    expect(similarity("x = 1", "x = 2")).toBe(0.75);
    expect(similarity("", "")).toBe(1);
    expect(similarity("a", "a")).toBe(1);
    expect(similarity("a", "ab")).toBe(0);
  });
});
