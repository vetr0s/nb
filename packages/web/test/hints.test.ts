// Which line of a code cell gets each variable's hint, and what it says.
import { expect, test } from "bun:test";
import type { VarInfo } from "@nb/protocol";
import { hintLines } from "../src/hints.ts";

const DF: VarInfo = { name: "df", type: "DataFrame", summary: "150×5" };
const hints = (source: string, vars: readonly VarInfo[]): Record<number, string> => Object.fromEntries(hintLines(source.split("\n"), vars));

test("a hint follows the first line that assigns its variable", () => {
  const source = 'import pandas as pd\ndf = pd.read_csv("data/iris.csv")\ndf = df.dropna()';
  expect(hints(source, [DF])).toEqual({ 2: "df · DataFrame 150×5" });
});

test("a variable without a summary shows its type", () => {
  expect(hints("p = Point()", [{ name: "p", type: "Point", summary: "" }])).toEqual({ 1: "p · Point" });
});

test("annotated and unpacking assignments count, in the order the line names them", () => {
  const vars: VarInfo[] = [
    { name: "b", type: "str", summary: "'two'" },
    { name: "a", type: "int", summary: "1" },
    { name: "n", type: "int", summary: "4" },
    { name: "ä", type: "int", summary: "5" },
  ];
  expect(hints("a, b = 1, 'two'\nn: int = 4\nä=5", vars)).toEqual({ 1: "a · int 1  b · str 'two'", 2: "n · int 4", 3: "ä · int 5" });
});

test("lines that only use, change or compare a variable get no hint", () => {
  const vars: VarInfo[] = [{ name: "x", type: "list", summary: "len 2" }];
  for (const line of ["x == 1", "x += [1]", "x[0] = 1", "x.attr = 1", "f(x=1)", "    x = 1", "# x = 1", "x: list", "if x: y = 1"]) {
    expect({ line, hints: hints(line, vars) }).toEqual({ line, hints: {} });
  }
});

test("a variable that no line assigns, and a line that assigns no reported variable, get nothing", () => {
  expect(hints("xs.append(2)\ny = 1", [{ name: "xs", type: "list", summary: "len 2" }])).toEqual({});
});
