// The code that a table's column menu inserts, the variable in its cell that it names, and which of the table's
// columns get a menu. The last test runs that code in a real kernel with pandas.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FRAME_COLUMNS, type KernelMessage } from "@nb/protocol";
import { KernelProcess } from "../../server/src/kernel/process.ts";
import { actionsOf, frameColumns, frameName, histogram, scatter, scatterTargets, sortFilter, type Columns, type FrameColumns } from "../src/columns.tsx";
import { tableOf } from "../src/table.ts";

const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
const hasDeps = python !== null && Bun.spawnSync([python, "-c", "import pandas, matplotlib"]).exitCode === 0;
const IRIS = join(import.meta.dir, "../../../examples/iris/data/iris.csv");
const IRIS_NAMES = ["sepal_length", "sepal_width", "petal_length", "petal_width", "species"];

test("a cell's frame is the variable that its last statement is", () => {
  expect(frameName('import pandas as pd\ndf = pd.read_csv("data/iris.csv")\ndf')).toBe("df");
  expect(frameName("means  # all of it\n\n# the end\n")).toBe("means");
  expect(frameName("a = 1; df")).toBe("df");
  expect(frameName("x = df\nx")).toBe("x");
  expect(frameName("データ")).toBe("データ");
});

test("a cell that ends in any other expression has no frame, as running that again could take hours or give other rows", () => {
  for (const source of [
    'df.groupby("species").mean()', "df.tail()", 'df.sort_values("petal_length")', "df[df.petal_length > 1]", "df.sample(10)",
    "df.T", "(df)", "a + b", "df, df", "-df",
  ]) {
    expect({ source, frame: frameName(source) }).toEqual({ source, frame: null });
  }
});

test("a cell that hides its value with a `;`, or ends in no expression or in one that Python refuses, has no frame", () => {
  for (const source of ["df;", "df ;  # quiet", "a = 1; df;", "", "df = 1", "if x:\n    df", "# df", "df[", "x = 1\n  df", "  df", "df = (", "yield df"]) {
    expect({ source, frame: frameName(source) }).toEqual({ source, frame: null });
  }
});

test("a histogram and a scatter plot name their columns, end in `;` so that no value shows, and bind no name", () => {
  const header = ["sepal_length", "petal_length", "petal_width"];
  expect(histogram("df", header, 1)).toBe('df["petal_length"].plot.hist();');
  expect(scatter("df", header, 1, 2)).toBe('df.plot.scatter(x="petal_length", y="petal_width");');
});

test("a column whose name looks like a name is taken by it", () => {
  const header = ["ünï", "_x", "class", "Truth", "x2"];
  expect(header.map((_, at) => histogram("df", header, at))).toEqual(header.map((name) => `df["${name}"].plot.hist();`));
});

test("a column whose name could be a number's, a date's or another label's that isn't a string is taken by its place", () => {
  // In the CSV, the label 0 reads "0", 1.5 "1.5", True "True" and float("inf") "inf", and no string can be told from them.
  const header = ["0", "1.5", "-1", "True", "False", "None", "inf", "2020-01-01 00:00:00", "sepal length", 'say "hi"', "two\nlines", "", "a"];
  expect(header.map((_, at) => histogram("df", header, at))).toEqual([
    ...header.slice(0, -1).map((_, at) => `df.iloc[:, ${at}].plot.hist();`),
    'df["a"].plot.hist();',
  ]);
  expect(scatter("df", header, 0, 12)).toBe('df.plot.scatter(x=df.columns[0], y="a");');
  expect(scatter("df", header, 3, 6)).toBe("df.plot.scatter(x=df.columns[3], y=df.columns[6]);");
});

test("sort and filter code names the cell's frame and the column, and filters before it sorts", () => {
  const header = ["sepal_length", "petal_length"];
  for (const frame of ["df", "means", "longest"]) {
    expect(sortFilter(frame, header, 1, "", "ascending")).toBe(`${frame}.sort_values("petal_length")`);
    expect(sortFilter(frame, header, 1, "", "descending")).toBe(`${frame}.sort_values("petal_length", ascending=False)`);
    expect(sortFilter(frame, header, 1, "> 6", "unsorted")).toBe(`${frame}[${frame}["petal_length"] > 6]`);
    expect(sortFilter(frame, header, 1, "> 6", "ascending")).toBe(`${frame}[${frame}["petal_length"] > 6].sort_values("petal_length")`);
    expect(sortFilter(frame, header, 1, "> 6", "descending")).toBe(`${frame}[${frame}["petal_length"] > 6].sort_values("petal_length", ascending=False)`);
  }
});

test("sort and filter code takes a column that isn't a string label by its place", () => {
  const header = ["0", "1.5", "-1", "True", "False", "None", "inf", "2020-01-01 00:00:00", "sepal length", 'say "hi"', "two\nlines", "", "a"];
  for (const at of header.slice(0, -1).keys()) {
    expect(sortFilter("df", header, at, "> 1", "ascending")).toBe(`df[df.iloc[:, ${at}] > 1].sort_values(df.columns[${at}])`);
  }
  expect(sortFilter("df", header, 12, "> 1", "descending")).toBe('df[df["a"] > 1].sort_values("a", ascending=False)');
});

test("filter text is trimmed, and text that starts with a dot follows the column with no space", () => {
  expect(sortFilter("df", ["x"], 0, "  > 6 ", "unsorted")).toBe('df[df["x"] > 6]');
  expect(sortFilter("df", ["x"], 0, ".between(1, 2)", "unsorted")).toBe('df[df["x"].between(1, 2)]');
  expect(sortFilter("df", ["x"], 0, "\t.isna() ", "unsorted")).toBe('df[df["x"].isna()]');
  expect(sortFilter("df", ["x"], 0, "==1", "unsorted")).toBe('df[df["x"] ==1]');
});

test("with no filter and no order there is no code", () => {
  expect(sortFilter("df", ["x"], 0, "", "unsorted")).toBeNull();
  expect(sortFilter("df", ["x"], 0, "   ", "unsorted")).toBeNull();
});

test("the columns after a frame's index get menus, and a histogram only if the kernel says they hold numbers", () => {
  // As iris, whose index counts its rows and so isn't shown.
  expect(frameColumns(tableOf(",a,b,s\n0,1,2,x\n1,3,4,y\n", false), "index,number,number,other")).toEqual({
    offset: 0,
    header: ["a", "b", "s"],
    numbers: [true, true, false],
  });
  // As after groupby, sort_values and tail.
  expect(frameColumns(tableOf("species,a\nsetosa,1\n", false), "index,number")).toEqual({ offset: 1, header: ["a"], numbers: [true] });
  expect(frameColumns(tableOf(",a,s\n7,1,x\n3,2,y\n", false), "index,number,other")).toEqual({ offset: 1, header: ["a", "s"], numbers: [true, false] });
  expect(frameColumns(tableOf(",a\n145,1\n146,2\n", false), "index,number")).toEqual({ offset: 1, header: ["a"], numbers: [true] });
  // An index of two levels, whose first counts the rows, and a column of strings of digits.
  expect(frameColumns(tableOf(",k,a\n0,x,1\n1,y,2\n", false), "index,index,other")).toEqual({ offset: 1, header: ["a"], numbers: [false] });
  // As after a groupby of two keys, whose index shows both levels.
  expect(frameColumns(tableOf("species,big,a\nsetosa,False,1\n", false), "index,index,number")).toEqual({ offset: 2, header: ["a"], numbers: [true] });
});

test("a table that the kernel didn't describe, or whose columns don't line up with what it said, gets no menus", () => {
  const table = tableOf(",a\n0,1\n1,2\n", false);
  expect(frameColumns(table, undefined)).toBeNull();
  expect(frameColumns(table, "index,number,number")).toBeNull();
  expect(frameColumns(tableOf(",a,a\n,x,y\ni,,\n0,1,2\n", false), undefined)).toBeNull();
});

/** The menus of a frame's columns. Their actions insert into `plots`, and a scatter plot's second menu inserts a plot for each of its items. */
function menusOf(frame: string, found: FrameColumns, plots: string[] = []): Columns {
  return {
    ...found,
    frame,
    menu: null,
    setMenu: (menu) => {
      if (menu?.view === "against") plots.push(...scatterTargets(found, menu.at).map((y) => scatter(frame, found.header, menu.at, y)));
    },
    insert: (code) => plots.push(code),
  };
}

/** The code of each plot that the menus of a frame's columns offer. */
function offeredPlots(frame: string, found: FrameColumns): string[] {
  const plots: string[] = [];
  const columns = menusOf(frame, found, plots);
  for (const at of found.header.keys()) for (const { run } of actionsOf(columns, at)) run({} as HTMLElement);
  return plots;
}

test("only a column of numbers offers a scatter plot, against only the other columns of numbers, as pandas drops bools and fails on mixed objects", () => {
  const labels = (found: FrameColumns): string[][] => found.header.map((_, at) => actionsOf(menusOf("h", found), at).map(({ label }) => label));
  const found = frameColumns(tableOf(",x,flag,n,s\n0,1.5,True,1,a\n1,2.5,False,2,b\n", false), "index,number,other,number,other")!;
  const numbers = ["Plot histogram", "Plot against column…", "Sort · Filter…"];
  expect(labels(found)).toEqual([numbers, [], numbers, []]);
  expect(found.header.map((_, at) => scatterTargets(found, at))).toEqual([[2], [], [0], []]);
  expect(offeredPlots("h", found)).toEqual(['h["x"].plot.hist();', 'h.plot.scatter(x="x", y="n");', 'h["n"].plot.hist();', 'h.plot.scatter(x="n", y="x");']);
  // The only column of numbers has none to be plotted against.
  const alone = frameColumns(tableOf(",x,flag,s\n0,1.5,True,a\n1,2.5,False,b\n", false), "index,number,other,other")!;
  expect(labels(alone)).toEqual([["Plot histogram", "Sort · Filter…"], [], []]);
  expect(alone.header.map((_, at) => scatterTargets(alone, at))).toEqual([[], [], []]);
});

let runs = 0;

/** Runs code in a kernel, and resolves to the messages of that run, up to its done. */
function run(kernel: KernelProcess, code: string): Promise<KernelMessage[]> {
  const execId = `e${++runs}`;
  return new Promise((resolve) => {
    const messages: KernelMessage[] = [];
    const off = kernel.onMessage((message) => {
      if (!("exec_id" in message) || message.exec_id !== execId) return;
      messages.push(message);
      if (message.type !== "done") return;
      off();
      resolve(messages);
    });
    kernel.send({ type: "execute", exec_id: execId, code });
  });
}

/** Runs `body` with a kernel in which `df` is iris. */
async function withIris(body: (kernel: KernelProcess) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "nb-columns-"));
  const kernel = new KernelProcess({ python: python!, cwd, env: { NB_BLOB_DIR: join(cwd, "blobs") } });
  try {
    expect((await run(kernel, `import pandas as pd\ndf = pd.read_csv(${JSON.stringify(IRIS)})`)).at(-1)).toMatchObject({ status: "ok" });
    await body(kernel);
  } finally {
    await kernel.shutdown();
    rmSync(cwd, { recursive: true, force: true });
  }
}

const IRIS_COLUMNS = { offset: 1, header: IRIS_NAMES, numbers: [true, true, true, true, false] };

/** Cells that end in a frame made from iris, and the columns of that frame. */
const CELLS = [
  ['means = df.groupby("species").mean()\nmeans', { offset: 1, header: IRIS_NAMES.slice(0, 4), numbers: [true, true, true, true] }],
  ['pairs = df.assign(big=df.petal_length > 4).groupby(["species", "big"]).mean()\npairs', { offset: 2, header: IRIS_NAMES.slice(0, 4), numbers: [true, true, true, true] }],
  ['longest = df.sort_values("petal_length", ascending=False)\nlongest', IRIS_COLUMNS],
  ["last = df.tail()\nlast", IRIS_COLUMNS],
  // Columns named by numbers, so taken by their place, the third of strings of digits.
  [
    "numbered = pd.DataFrame({0: df.petal_length, 1: df.sepal_length, 2: df.species.str.len().astype(str)})\nnumbered",
    { offset: 0, header: ["0", "1", "2"], numbers: [true, true, false] },
  ],
  // Numbers, one with a missing value, among a bool, strings and a column of strings and ints.
  [
    'kinds = pd.DataFrame({"x": df.petal_length, "flag": df.petal_length > 4, "n": df.index, "s": df.species, "mixed": df.species.where(df.index % 2 == 0, df.index), "na": pd.array([None, *range(149)], dtype="Int64")})\nkinds',
    { offset: 0, header: ["x", "flag", "n", "s", "mixed", "na"], numbers: [true, false, true, false, false, true] },
  ],
] as const;

// It runs where pandas and matplotlib are installed (set NB_TEST_PYTHON to such a python).
test.skipIf(!hasDeps)("iris: every plot that the column menus offer runs in pandas after groupby, sort_values and tail, and beside bools, strings and mixed objects, and shows only a figure", () =>
  withIris(async (kernel) => {
    for (const [cell, expected] of CELLS) {
      const result = (await run(kernel, cell)).find((message) => message.type === "result");
      const text = (mime: string): string | undefined => (result?.type === "result" ? result.data.find((d) => d.mime === mime)?.text : undefined);
      const columns = frameColumns(tableOf(text("text/csv") ?? "", false), text(FRAME_COLUMNS));
      expect({ cell, columns }).toEqual({ cell, columns: expected });
      for (const code of offeredPlots(frameName(cell)!, expected)) {
        const messages = await run(kernel, code);
        const shown = messages.filter(({ type }) => type !== "stream").map((message) => (message.type === "done" ? message.status : message.type));
        expect({ code, shown }).toEqual({ code, shown: ["started", "display", "ok"] });
      }
    }
  }), 120_000);

test.skipIf(!hasDeps)("iris: sort and filter code runs in pandas after groupby, sort_values and tail, and on columns named by numbers, and shows a table", () =>
  withIris(async (kernel) => {
    const settings = [["> 4", "unsorted"], [".between(1, 2)", "unsorted"], ["", "ascending"], ["", "descending"], ["> 4", "descending"]] as const;
    for (const [cell, { header, numbers }] of [["df", { ...IRIS_COLUMNS, offset: 0 }], ...CELLS] as const) {
      expect((await run(kernel, cell)).at(-1)).toMatchObject({ status: "ok" });
      for (const [filter, order] of settings) {
        const code = sortFilter(frameName(cell)!, header, numbers.indexOf(true), filter, order)!;
        const messages = await run(kernel, code);
        const done = messages.at(-1);
        const result = messages.find((message) => message.type === "result");
        const csv = result?.type === "result" && result.data.some(({ mime }) => mime === "text/csv");
        expect({ code, status: done?.type === "done" ? done.status : done?.type, csv }).toEqual({ code, status: "ok", csv: true });
      }
    }
  }), 120_000);
