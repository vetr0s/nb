// A DataFrame's CSV as the table that the page shows and copies.
import { expect, test } from "bun:test";
import { cellText, markdownOf, tableOf } from "../src/table.ts";

test("a table drops only a plain counting index, and says whether it starts with another", () => {
  expect(tableOf(",a\n0,x\n1,y\n", false)).toEqual({ header: ["a"], rows: [["x"], ["y"]], index: false });
  expect(tableOf(",a\n", false)).toEqual({ header: ["a"], rows: [], index: false });
  expect(tableOf("id,a\n0,x\n1,y\n", false)).toEqual({ header: ["id", "a"], rows: [["0", "x"], ["1", "y"]], index: true });
  expect(tableOf(",a\n5,x\n6,y\n", false)).toEqual({ header: ["", "a"], rows: [["5", "x"], ["6", "y"]], index: true });
  expect(tableOf(",,a\n0,x,1\n1,y,2\n", false)).toEqual({ header: ["", "", "a"], rows: [["0", "x", "1"], ["1", "y", "2"]], index: true });
  expect(tableOf('""\n0\n1\n', false)).toEqual({ header: [""], rows: [["0"], ["1"]], index: true });
});

test("quoted fields keep their commas, quotes and newlines", () => {
  const csv = 'k,a,b,c\nx,"1,2","say ""hi""","two\nlines"\ny,"","""","\n"\n';
  const rows = [["x", "1,2", 'say "hi"', "two\nlines"], ["y", "", '"', "\n"]];
  expect(tableOf(csv, false)).toEqual({ header: ["k", "a", "b", "c"], rows, index: true });
  expect(tableOf(csv.trimEnd(), false).rows).toEqual(rows);
  expect(tableOf(`${csv}z,"half a\nro`, true).rows).toEqual(rows);
  expect(tableOf("k,a\nx,1\ny,2", true).rows).toEqual([["x", "1"]]);
  expect(tableOf("a header longer than the cu", true)).toEqual({ header: [], rows: [], index: true });
});

test("a cell shows six decimals and 50 characters", () => {
  const letters = (count: number): string => "w".repeat(count);
  for (const [value, text] of [
    ["5.005999999999999", "5.006"],
    ["-0.33333333333333331", "-0.333333"],
    ["19.9999999999", "20"],
    ["1.2345678901e-05", "1.234568e-05"],
    ["1234567890.1234567", "1234567890.123457"],
    ["12345678901234567890.1234567", "12345678901234567890.1234567"], // not a float, so rounding it as one would change it
    ["5.1", "5.1"],
    ["5.123456", "5.123456"],
    ["1e-05", "1e-05"],
    ["1.2.34567890", "1.2.34567890"],
    ["", ""],
    [letters(50), letters(50)],
    [letters(51), `${letters(49)}…`],
    ["😀".repeat(51), `${"😀".repeat(49)}…`],
  ] as const) {
    expect(cellText(value)).toBe(text);
  }
});

test("a Markdown table escapes bars and joins lines", () => {
  const table = { header: ["a|b", "c"], rows: [["1 | 2", "two\nlines"], ["5.005999999999999", ""]], index: false };
  expect(markdownOf(table)).toBe("| a\\|b | c |\n| --- | --- |\n| 1 \\| 2 | two lines |\n| 5.005999999999999 |  |");
});
