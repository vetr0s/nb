// The code that a table's column menu inserts, and where in its cell it finds the table's frame.
import { expect, test } from "bun:test";
import { histogram, numeric, scatter, valueCode } from "../src/columns.tsx";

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

test("a histogram and a scatter plot name their columns, and bind no name that a hint shows", () => {
  const header = ["sepal_length", "petal_length", "petal_width"];
  expect(histogram("df", header, 1)).toBe('_ = df["petal_length"].plot.hist()');
  expect(scatter("df", header, 1, 2)).toBe('_ = df.plot.scatter(x="petal_length", y="petal_width")');
  expect(histogram("(a + b)", header, 0)).toBe('_ = (a + b)["sepal_length"].plot.hist()');
});

test("a column whose name looks like a name is taken by it", () => {
  const header = ["ünï", "_x", "class", "Truth", "x2"];
  expect(header.map((_, at) => histogram("df", header, at))).toEqual(header.map((name) => `_ = df["${name}"].plot.hist()`));
});

test("a column whose name could be a number's, a date's or another label's that isn't a string is taken by its place", () => {
  // In the CSV, the label 0 reads "0", 1.5 "1.5", True "True" and float("inf") "inf", and no string can be told from them.
  const header = ["0", "1.5", "-1", "True", "False", "None", "inf", "2020-01-01 00:00:00", "sepal length", 'say "hi"', "two\nlines", "", "a"];
  expect(header.map((_, at) => histogram("df", header, at))).toEqual([
    ...header.slice(0, -1).map((_, at) => `_ = df[df.columns[${at}]].plot.hist()`),
    '_ = df["a"].plot.hist()',
  ]);
  expect(scatter("df", header, 0, 12)).toBe('_ = df.plot.scatter(x=df.columns[0], y="a")');
  expect(scatter("df", header, 3, 6)).toBe("_ = df.plot.scatter(x=df.columns[3], y=df.columns[6])");
});

test("a histogram is only of a column that shows numbers, some of which may be missing", () => {
  const rows = [
    ["5.1", "setosa", "3", "", "1e-05", "inf", "True", "0x10", "", "2020-01-01"],
    ["-4.9", "versicolor", "", "", ".5", "1", "False", "1", "1 ", "2020-01-02"],
  ];
  expect(rows[0]!.map((_, at) => numeric(rows, at))).toEqual([true, false, true, false, true, false, false, false, false, false]);
  expect(numeric([], 0)).toBe(false);
  // The kernel writes a missing value as NaN.
  expect(numeric([["NaN"], ["1.5"]], 0)).toBe(true);
  expect(numeric([["NaN"], ["NaN"]], 0)).toBe(false);
});
