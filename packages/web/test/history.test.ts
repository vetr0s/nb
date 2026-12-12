// The parts of the history view that are plain functions. The `history` scenes check the view.
import { expect, test } from "bun:test";
import { lineDiff, versionTime } from "../src/history.tsx";

/** The lines as the diff box shows them. */
const shown = (before: string, after: string): string[] => lineDiff(before, after).map(({ mark, text }) => `${mark} ${text}`);

test("lineDiff marks removed, added and shared lines", () => {
  expect(shown("from pictures import Picture\n\nPicture(480, 200)\n", "from pictures import Picture\n\nPicture(480, 120)")).toEqual([
    "  from pictures import Picture",
    "  ",
    "- Picture(480, 200)",
    "+ Picture(480, 120)",
  ]);
  expect(shown("a = 1\nb = 2", "a = 1\nb = 2\nc = 3\n")).toEqual(["  a = 1", "  b = 2", "+ c = 3"]);
  expect(shown("x = 1\nprint(x)\n", "x = 1\nprint(x)\n")).toEqual(["  x = 1", "  print(x)"]);
  expect(shown("", "x = 1")).toEqual(["+ x = 1"]);
  expect(shown("x = 1\n", "")).toEqual(["- x = 1"]);
  expect(shown("", "")).toEqual([]);
  expect(shown("x = 1\n", "x = 1")).toEqual(["  x = 1"]);
  expect(shown("x = 1\n\n", "x = 1\n")).toEqual(["  x = 1", "- "]);
});

test("versionTime is the time today and the date before", () => {
  const now = new Date(2026, 11, 11, 15, 30).getTime();
  expect(versionTime(new Date(2026, 11, 11, 14, 2).getTime(), now)).toBe("14:02");
  expect(versionTime(new Date(2026, 11, 11, 9, 5).getTime(), now)).toBe("09:05");
  expect(versionTime(new Date(2026, 11, 11, 0, 0).getTime(), now)).toBe("00:00");
  expect(versionTime(new Date(2026, 11, 10, 23, 59).getTime(), now)).toBe("10 Dec");
  expect(versionTime(new Date(2026, 11, 9, 14, 2).getTime(), now)).toBe("9 Dec");
});
