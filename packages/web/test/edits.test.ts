// What a code cell's editor shows, sends and takes from the server. The scenes check the editor itself.
import { expect, test } from "bun:test";
import { difference, sourceOf, takes, textOf, type Sync } from "../src/edits.ts";

/** A page that has the server's `source`, and whose edits `sent` haven't come back. */
const sync = (source: string, ...sent: string[]): Sync => ({ sent, source, version: 0 });

test("an editor shows a source without its final newline, and writes it back with one", () => {
  const cases = [
    ["", "", ""],
    ["a\n", "a", "a\n"],
    ["a", "a", "a\n"],
    ["a\n\n", "a\n", "a\n\n"],
    ["a\r\nb\r\n", "a\nb", "a\nb\n"],
    ["a\rb\r", "a\nb", "a\nb\n"],
  ] as const;
  for (const [source, text, written] of cases) {
    expect(textOf(source)).toBe(text);
    expect(sourceOf(text)).toBe(written);
  }
});

test("a page's own edits coming back leave its text alone", () => {
  const page = sync("");
  for (const back of [["x", "xy", "x"], ["x"]]) {
    page.sent.push("x", "xy", "x");
    for (const source of back) expect(takes(page, source, 0)).toBe(false);
  }
  page.sent.push("xyz");
  expect(takes(page, "xyz", 0)).toBe(false);
  expect(page.sent).toEqual([]); // with the last one back, so are those before it
});

test("another client's edit is taken, unless an own edit is on its way", () => {
  const page = sync("a");
  expect(takes(page, "b", 0)).toBe(true);
  page.sent.push("bx", "bxy");
  expect(takes(page, "c", 0)).toBe(false);
  expect(takes(page, "bx", 0)).toBe(false);
  expect(takes(page, "d", 0)).toBe(false);
  expect(takes(page, "bxy", 0)).toBe(false);
  expect(takes(page, "e", 0)).toBe(true);
});

test("a change in the file is taken even then, and one elsewhere in the file is not", () => {
  const page = sync("a", "ax", "axy", "axyz");
  expect(takes(page, "a", 1)).toBe(false);
  expect(takes(page, "ax", 1)).toBe(false);
  expect(takes(page, "ax", 2)).toBe(false);
  expect(takes(page, "file", 3)).toBe(true);
  // The edits that were on their way went to a new cell, so they never come back to this one.
  expect(takes(page, "b", 3)).toBe(true);
  page.sent.push("bx");
  expect(takes(page, "c", 3)).toBe(false);
});

test("a snapshot is never an own edit coming back, even with the source of one", () => {
  const elsewhere = sync("a\n", "ax\n", "a\n");
  for (const version of [1, 2]) expect(takes(elsewhere, "a\n", version)).toBe(false);
  expect(takes(elsewhere, "ax\n", 2)).toBe(false);
  expect(takes(elsewhere, "a\n", 2)).toBe(false);
  expect(elsewhere.sent).toEqual([]);

  const here = sync("a\n", "ax\n", "axy\n");
  expect(takes(here, "ax\n", 1)).toBe(true);
  expect(here.sent).toEqual([]);
});

test("a change covers only the span that differs", () => {
  const cases = [
    ["a = 1", "a = 1", { from: 5, to: 5, insert: "" }],
    ["import math\nx", "import math, sys\nx", { from: 11, to: 11, insert: ", sys" }],
    ["a = 12", "a = 2", { from: 4, to: 5, insert: "" }],
    ["a = 1 + b", "a = 23 + b", { from: 4, to: 5, insert: "23" }],
    ["aa", "aaa", { from: 2, to: 2, insert: "a" }],
    ["aaa", "aa", { from: 2, to: 3, insert: "" }],
    ["", "a", { from: 0, to: 0, insert: "a" }],
  ] as const;
  for (const [from, to, change] of cases) {
    expect(difference(from, to)).toEqual(change);
    expect(from.slice(0, change.from) + change.insert + from.slice(change.to)).toBe(to);
  }
});
