import { describe, expect, test } from "bun:test";
import { parse, type Cell, type MarkerAttr, type ParseError } from "../src/index.ts";

// Expected values are whole `Cell` objects, so these tests pin down exactly
// what the Cell model holds after a parse.
function code(source: string, attrs: MarkerAttr[] = []): Cell {
  return { kind: "code", source, attrs, hasMarker: true };
}
function md(source: string, attrs: MarkerAttr[] = []): Cell {
  return { kind: "md", source, attrs, hasMarker: true };
}
function leading(source: string): Cell {
  return { kind: "code", source, attrs: [], hasMarker: false };
}
function invalid(marker: string, source: string): Cell {
  return { kind: "code", source, attrs: [], hasMarker: true, invalidMarker: marker };
}

const cases: [string, string, Cell[]][] = [
  // the brief's example, as nb writes it
  [
    "brief example",
    [
      "# %% [md]",
      "# # Iris quick look",
      "# Load the sample data and plot petal sizes.",
      "",
      "# %%",
      "import pandas as pd",
      'df = pd.read_csv("data/iris.csv")',
      "",
      '# %% pin="figures/petal.svg" hide',
      'fig = df.plot.scatter(x="petal_length", y="petal_width", logy=True)',
      "",
    ].join("\n"),
    [
      md("# Iris quick look\nLoad the sample data and plot petal sizes.\n"),
      code('import pandas as pd\ndf = pd.read_csv("data/iris.csv")\n'),
      code('fig = df.plot.scatter(x="petal_length", y="petal_width", logy=True)\n', [
        { key: "pin", value: "figures/petal.svg", raw: 'pin="figures/petal.svg"' },
        { key: "hide", value: null, raw: "hide" },
      ]),
    ],
  ],

  // empty input and leading text
  ["empty file", "", []],
  ["leading text only", "import os\n", [leading("import os\n")]],
  ["leading text then a cell", "import os\n\n# %%\nx = 1\n", [leading("import os\n"), code("x = 1\n")]],
  ["leading blank line", "\n# %%\nx = 1\n", [leading(""), code("x = 1\n")]],
  ["leading text without separator", "import os\n# %%\nx = 1\n", [leading("import os\n"), code("x = 1\n")]],
  ["no leading cell when the file starts with a marker", "# %%\nx = 1\n", [code("x = 1\n")]],

  // empty cells
  ["lone marker", "# %%\n", [code("")]],
  ["empty cell between cells", "# %%\na\n\n# %%\n\n# %%\nb\n", [code("a\n"), code(""), code("b\n")]],
  ["empty cell with no separator", "# %%\n# %%\nb\n", [code(""), code("b\n")]],
  ["cell holding one blank line", "# %%\n\n\n# %%\nb\n", [code("\n"), code("b\n")]],
  ["empty last cell", "# %%\na\n\n# %%\n", [code("a\n"), code("")]],
  ["empty markdown cell", "# %% [md]\n\n# %%\nb\n", [md(""), code("b\n")]],

  // trailing newline variants
  ["no trailing newline", "# %%\nx = 1", [code("x = 1")]],
  ["one trailing newline", "# %%\nx = 1\n", [code("x = 1\n")]],
  ["extra trailing blank lines stay in the last cell", "# %%\nx = 1\n\n\n", [code("x = 1\n\n\n")]],
  ["marker as the last line without newline", "# %%\na\n\n# %%", [code("a\n"), code("")]],
  ["only the separator is dropped", "# %%\na\n\n\n# %%\nb\n", [code("a\n\n"), code("b\n")]],

  // markdown prefix
  ["markdown blank lines written as #", "# %% [md]\n# a\n#\n# b\n", [md("a\n\nb\n")]],
  ["markdown keeps inner indentation", "# %% [md]\n#   - item\n", [md("  - item\n")]],
  ["markdown keeps lines without the prefix", "# %% [md]\n#no space\nplain\n", [md("#no space\nplain\n")]],
  ["markdown without trailing newline", "# %% [md]\n# a\n#", [md("a\n")]],

  // markers
  ["markdown with attrs", "# %% [md] name=intro\n# Hi\n", [md("Hi\n", [{ key: "name", value: "intro", raw: "name=intro" }])]],
  ["indented marker is code", "# %%\nif x:\n    # %% not a marker\n    pass\n", [code("if x:\n    # %% not a marker\n    pass\n")]],
  ["#%% is a comment", "# %%\na\n#%%\nb\n", [code("a\n#%%\nb\n")]],
];

describe("parse", () => {
  for (const [name, text, cells] of cases) {
    test(name, () => {
      const result = parse(text);
      expect(result.cells).toEqual(cells);
      expect(result.eol).toBe("\n");
      expect(result.errors).toEqual([]);
    });
  }
});

describe("CRLF", () => {
  test("CRLF files parse like LF files and remember their line ending", () => {
    for (const [, text, cells] of cases) {
      const result = parse(text.replaceAll("\n", "\r\n"));
      expect(result.cells).toEqual(cells);
      expect(result.eol).toBe(text.includes("\n") ? "\r\n" : "\n");
    }
  });

  test("mixed line endings parse as LF and keep their CRs", () => {
    const result = parse("# %%\nx = 1\n\n# %%\ns = 'a'\r\nb = 2\n");
    expect(result.eol).toBe("\n");
    expect(result.cells).toEqual([code("x = 1\n"), code("s = 'a'\r\nb = 2\n")]);
  });

  test("mixed files drop a marker's CR and don't see a CRLF separator (#24)", () => {
    const result = parse("# %% hide\r\nx\r\n\r\n# %%\nb\n");
    expect(result.eol).toBe("\n");
    expect(result.cells).toEqual([
      code("x\r\n\r\n", [{ key: "hide", value: null, raw: "hide" }]),
      code("b\n"),
    ]);
  });

  test("a lone CR is kept as text", () => {
    expect(parse("# %%\r\na\rb\r\n").cells).toEqual([code("a\rb\n")]);
  });

  test("a blank `#` markdown line in a mixed file is a blank line that keeps its CR (#42)", () => {
    const result = parse("# %% [md]\n# a\r\n#\r\n# b\n#\r");
    expect(result.eol).toBe("\n");
    expect(result.cells).toEqual([md("a\r\n\r\nb\n\r")]);
  });
});

describe("byte order mark (#25)", () => {
  test("a leading BOM is not text, so the first marker opens a cell, and `bom` says to write it back", () => {
    const result = parse("\uFEFF# %% hide\nx = 1\n");
    expect(result.cells).toEqual([code("x = 1\n", [{ key: "hide", value: null, raw: "hide" }])]);
    expect(result.errors).toEqual([]);
    expect(result.bom).toBe(true);
  });

  test("leading text and CRLF files lose the BOM too, and a file without one has none", () => {
    expect(parse("\uFEFFimport os\r\n").cells).toEqual([leading("import os\n")]);
    expect(parse("\uFEFFimport os\r\n").bom).toBe(true);
    expect(parse("\uFEFF").cells).toEqual([]);
    expect(parse("# %%\nx = 1\n").bom).toBe(false);
    expect(parse("# %%\n\uFEFF").cells).toEqual([code("\uFEFF")]);
  });
});

describe("Jupytext titles and options (#46, #47)", () => {
  test("a titled markdown cell with options stays markdown and keeps its title", () => {
    const result = parse('# %% Intro [markdown] tags=["a", "b"]\n# # Iris\n\n# %% skip setup\nx = 1\n');
    expect(result.errors).toEqual([]);
    expect(result.cells).toEqual([
      { ...md("# Iris\n", [{ key: "tags", value: '["a", "b"]', raw: 'tags=["a", "b"]' }]), mdTag: "[markdown]", title: "Intro" },
      { ...code("x = 1\n"), title: "skip setup" },
    ]);
  });

  test("a markdown title that ends in one of nb's keys stays markdown", () => {
    for (const title of ["Rows to skip", "Data to hide", "Choose a name", "Where to pin", "Choose a name hide"]) {
      for (const tag of ["[markdown]", "[md]"]) {
        const result = parse(`# %% ${title} ${tag}\n# a\n`);
        expect(result.errors).toEqual([]);
        expect(result.cells).toMatchObject([{ kind: "md", source: "a\n", attrs: [], title }]);
      }
    }
  });

  test("a code title that ends in a bare value key keeps it", () => {
    const result = parse("# %% Choose a name\nx = 1\n\n# %% Where to pin hide\ny = 2\n");
    expect(result.errors).toEqual([]);
    expect(result.cells).toEqual([
      { ...code("x = 1\n"), title: "Choose a name" },
      { ...code("y = 2\n", [{ key: "hide", value: null, raw: "hide" }]), title: "Where to pin" },
    ]);
  });
});

describe("malformed markers", () => {
  test("a malformed marker still opens a cell, keeps its line and reports it", () => {
    const text = "# %%\na = 1\n\n# %% pin=\nb = 2\n\n# %%\nc = 3\n";
    const result = parse(text);
    expect(result.cells).toEqual([code("a = 1\n"), invalid("# %% pin=", "b = 2\n"), code("c = 3\n")]);
    const expected: ParseError[] = [{ line: 4, column: 6, message: '"pin" needs a value, e.g. pin="...".' }];
    expect(result.errors).toEqual(expected);
  });

  test("every malformed marker is reported with its line", () => {
    const result = parse("# %% [mdx]\n# %% hide=1\nx\n");
    expect(result.cells).toEqual([invalid("# %% [mdx]", ""), invalid("# %% hide=1", "x\n")]);
    expect(result.errors.map((e) => [e.line, e.column])).toEqual([
      [1, 6],
      [2, 6],
    ]);
  });

  test("a malformed markdown marker keeps its body verbatim as code", () => {
    const result = parse("# %% [md] pin=\n# hi\n");
    expect(result.cells).toEqual([invalid("# %% [md] pin=", "# hi\n")]);
    expect(result.errors.map((e) => [e.line, e.column])).toEqual([[1, 11]]);
  });

  test("the CR of a CRLF file is not part of the kept marker", () => {
    const result = parse("# %% pin=\r\nx\r\n");
    expect(result.cells).toEqual([invalid("# %% pin=", "x\n")]);
    expect(result.eol).toBe("\r\n");
  });
});

describe("spans", () => {
  const spans = (text: string): [number, number][] => parse(text).spans.map(({ first, last }) => [first, last]);

  test("an empty file has none", () => {
    expect(parse("").spans).toEqual([]);
  });

  test("a leading cell starts on line 1", () => {
    expect(spans("\n# %%\nx = 1\n")).toEqual([
      [1, 1],
      [2, 3],
    ]);
    expect(spans("import os\nimport re\n\n# %%\nx = 1\n")).toEqual([
      [1, 3],
      [4, 5],
    ]);
  });

  test("markdown and code cells end before the next marker", () => {
    expect(parse("# %% [md]\n# a\n\n# %%\nx = 1\n").spans).toEqual([
      { first: 1, last: 3 },
      { first: 4, last: 5 },
    ]);
    expect(spans("# %%\n# %%\na\n\n\n# %%\nb\n")).toEqual([
      [1, 1],
      [2, 5],
      [6, 7],
    ]);
  });

  test("the last cell ends on the last line, with or without a final newline", () => {
    expect(spans("# %%\nx = 1")).toEqual([[1, 2]]);
    expect(spans("# %%\nx = 1\n")).toEqual([[1, 2]]);
    expect(spans("# %%\nx = 1\n\n\n")).toEqual([[1, 4]]);
    expect(spans("# %%\na\n\n# %%")).toEqual([
      [1, 3],
      [4, 4],
    ]);
  });

  test("CRLF and a BOM give the same spans", () => {
    const text = "# %% [md]\n# a\n\n# %%\nx = 1\n";
    const expected: [number, number][] = [
      [1, 3],
      [4, 5],
    ];
    expect(spans(text.replaceAll("\n", "\r\n"))).toEqual(expected);
    expect(spans(`﻿${text}`)).toEqual(expected);
    expect(spans(`﻿${text.replaceAll("\n", "\r\n")}`)).toEqual(expected);
    expect(spans("﻿x = 1\n# %%\ny\n")).toEqual([
      [1, 1],
      [2, 3],
    ]);
  });

  test("a malformed marker starts a span", () => {
    expect(spans("# %%\na = 1\n\n# %% pin=\nb = 2\n\n# %%\nc = 3\n")).toEqual([
      [1, 3],
      [4, 6],
      [7, 8],
    ]);
  });
});

test("the iris example parses into its four cells", async () => {
  const text = await Bun.file(new URL("../../../examples/iris/iris.nb.py", import.meta.url)).text();
  const result = parse(text);
  expect(result.errors).toEqual([]);
  expect(result.cells.map((c) => [c.kind, c.hasMarker])).toEqual([
    ["md", true],
    ["code", true],
    ["code", true],
    ["code", true],
  ]);
  expect(result.cells[0]?.source).toBe("# Iris quick look\nLoad the sample data and plot petal sizes.\n");
  expect(result.cells[2]?.source).toBe('df.groupby("species").mean()\n');
});
