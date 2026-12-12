// Which line of a code cell gets each variable's hint, and what it says.
import { expect, test } from "bun:test";
import type { VarInfo } from "@nb/protocol";
import { hintLines } from "../src/hints.ts";

const DF: VarInfo = { name: "df", type: "DataFrame", summary: "150×5" };
const hints = (source: string, vars: readonly VarInfo[]): Record<number, string> => Object.fromEntries(hintLines(source, vars));
const ints = (...names: string[]): VarInfo[] => names.map((name, i) => ({ name, type: "int", summary: `${i + 1}` }));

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

test("chained, starred and grouped assignments name every target, and not the value", () => {
  expect(hints("x = y = 1", ints("x", "y"))).toEqual({ 1: "x · int 1  y · int 2" });
  expect(hints("a, *b = xs", ints("a", "b"))).toEqual({ 1: "a · int 1  b · int 2" });
  expect(hints("a = 1; b = 2", ints("a", "b"))).toEqual({ 1: "a · int 1  b · int 2" });
  expect(hints("x = y", ints("x", "y"))).toEqual({ 1: "x · int 1" });
  expect(hints("नमस्ते = 1", ints("नमस्ते"))).toEqual({ 1: "नमस्ते · int 1" });
});

test("parenthesized, bracketed and nested unpacking name every target, and not the value", () => {
  for (const source of ["(a, b) = t", "[a, b] = t", "(a,\n b) = t"]) {
    expect({ source, hints: hints(source, ints("a", "b")) }).toEqual({ source, hints: { 1: "a · int 1  b · int 2" } });
  }
  expect(hints("(a, [b, *c]) = t", ints("a", "b", "c"))).toEqual({ 1: "a · int 1  b · int 2  c · int 3" });
  for (const source of ["((a, b)) = t", "((a), b) = t", "[a, (b)] = t"]) {
    expect({ source, hints: hints(source, ints("a", "b")) }).toEqual({ source, hints: { 1: "a · int 1  b · int 2" } });
  }
  expect(hints("(a) = t", ints("a"))).toEqual({ 1: "a · int 1" });
  expect(hints("x = (a)", ints("x", "a"))).toEqual({ 1: "x · int 1" });
  expect(hints("(a, b) = (c, d) = t", ints("a", "b", "c", "d"))).toEqual({ 1: "a · int 1  b · int 2  c · int 3  d · int 4" });
  expect(hints("x = (a, b)", ints("x", "a", "b"))).toEqual({ 1: "x · int 1" });
  expect(hints("x = y = [a, b]", ints("x", "y", "a", "b"))).toEqual({ 1: "x · int 1  y · int 2" });
  expect(hints("(x.y, a) = t", ints("x", "y", "a"))).toEqual({ 1: "a · int 3" });
  expect(hints("[x[i], a] = t", ints("x", "i", "a"))).toEqual({ 1: "a · int 3" });
});

test("a line inside a string, brackets or a block is not an assignment", () => {
  const config = 'config = """\n[db]\nhost = "x"\n"""\nhost = parse(config)';
  expect(hints(config, ints("config", "host"))).toEqual({ 1: "config · int 1", 5: "host · int 2" });
  expect(hints("cfg = dict(\na=1,\n)\na = 2", ints("cfg", "a"))).toEqual({ 1: "cfg · int 1", 4: "a · int 2" });
  expect(hints("if x:\n    y = 1\ny = 2", ints("y"))).toEqual({ 3: "y · int 1" });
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
