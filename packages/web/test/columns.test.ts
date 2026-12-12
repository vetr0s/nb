// The code that a table's column menu inserts, and where in its cell it finds the table's frame.
import { expect, test } from "bun:test";
import { histogram, scatter, valueCode } from "../src/columns.tsx";

test("a cell's value is its last statement, if that is an expression", () => {
  expect(valueCode('import pandas as pd\ndf = pd.read_csv("data/iris.csv")\ndf')).toBe("df");
  expect(valueCode('df.groupby("species").mean()\n')).toBe('df.groupby("species").mean()');
  expect(valueCode("df  # all of it\n\n# the end\n")).toBe("df");
  expect(valueCode("a = 1; df")).toBe("df");
  expect(valueCode("df;")).toBe("df");
  expect(valueCode("(df\n  .head())")).toBe("(df\n  .head())");
  expect(valueCode("df \\\n  .head()")).toBe("df \\\n  .head()");
  expect(valueCode("df[df.petal_length > 1]")).toBe("df[df.petal_length > 1]");
});

test("a value that a subscript would split is put in brackets", () => {
  expect(valueCode("a + b")).toBe("(a + b)");
  expect(valueCode("x if y else z")).toBe("(x if y else z)");
  expect(valueCode("-df")).toBe("(-df)");
  expect(valueCode("df, df")).toBe("(df, df)");
});

test("a cell that ends in no expression, or in one that Python refuses, has no value", () => {
  for (const source of ["", "df = 1", "if x:\n    df", "# df", "df[", "x = 1\n  df", "  df", "df = (", "yield df"]) {
    expect({ source, value: valueCode(source) }).toEqual({ source, value: null });
  }
});

test("a histogram and a scatter plot name their columns", () => {
  const header = ["sepal_length", "petal_length", "petal_width"];
  expect(histogram("df", header, 1)).toBe('fig = df["petal_length"].plot.hist()');
  expect(scatter("df", header, 1, 2)).toBe('fig = df.plot.scatter(x="petal_length", y="petal_width")');
  expect(histogram("(a + b)", header, 0)).toBe('fig = (a + b)["sepal_length"].plot.hist()');
});

test("a name is written as Python reads it back", () => {
  const header = ['say "hi"', "back\\slash", "two\nlines", "ünï 😀"];
  expect(header.map((_, at) => histogram("df", header, at))).toEqual([
    'fig = df["say \\"hi\\""].plot.hist()',
    'fig = df["back\\\\slash"].plot.hist()',
    'fig = df["two\\nlines"].plot.hist()',
    'fig = df["ünï 😀"].plot.hist()',
  ]);
});

test("a column whose name could be a number's is taken by its place", () => {
  // The CSV of a frame made from an array names its columns 0, 1, …, which are numbers, not text.
  const header = ["0", "1", "a"];
  expect(histogram("df", header, 1)).toBe("fig = df[df.columns[1]].plot.hist()");
  expect(scatter("df", header, 0, 2)).toBe('fig = df.plot.scatter(x=df.columns[0], y="a")');
});
