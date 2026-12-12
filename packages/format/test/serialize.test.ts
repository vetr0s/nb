import { describe, expect, test } from "bun:test";
import {
  formatAttr,
  hasAttr,
  isMarkerLine,
  makeAttr,
  parse,
  parseMarker,
  serialize,
  withPin,
  type Cell,
  type Eol,
  type MarkerAttr,
} from "../src/index.ts";

// Files exactly as nb writes them: serialize(parse(t)) must give back t.
const canonical: [string, string][] = [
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
  ],
  ["empty file", ""],
  ["leading text only", "import os\n"],
  ["leading text without a trailing newline", "import os"],
  ["leading text then a cell", "import os\n\n# %%\nx = 1\n"],
  ["leading blank line", "\n# %%\nx = 1\n"],
  ["lone marker", "# %%\n"],
  ["empty cells", "# %%\na\n\n# %%\n\n# %%\nb\n"],
  ["cell holding one blank line", "# %%\n\n\n# %%\nb\n"],
  ["empty last cell", "# %%\na\n\n# %%\n"],
  ["empty markdown cell", "# %% [md]\n\n# %%\nb\n"],
  ["no trailing newline", "# %%\nx = 1"],
  ["extra trailing blank lines", "# %%\nx = 1\n\n\n"],
  ["blank lines kept before the separator", "# %%\na\n\n\n# %%\nb\n"],
  ["markdown blank lines", "# %% [md]\n# a\n#\n# b\n"],
  ["markdown leading and trailing blank lines", "# %% [md]\n#\n# a\n#\n\n# %%\nx\n"],
  ["markdown indentation", "# %% [md]\n#   - item\n#     more\n"],
  ["markdown without trailing newline", "# %% [md]\n# a"],
  ["markdown with attrs", "# %% [md] name=intro\n# Hi\n"],
  ["attribute spellings", "# %% pin='a b.svg' name=\"x\" owner=ana flag k=\"\" e=\"C:\\\\figs\\\\\"\nx\n"],
  ["indented marker is code", "# %%\nif x:\n    # %% not a marker\n    pass\n"],
  ["comments that aren't markers", "# %%\na\n#%%\n# %%%\nb\n"],
  ["invalid marker kept verbatim", "# %%\na = 1\n\n# %% pin=\nb = 2\n\n# %% [md] pin=\n# hi\n"],
  ["CR inside a line", "# %%\na\rb\n"],
  ["byte order mark", "\uFEFF# %%\nx = 1\n"],
  ["byte order mark only", "\uFEFF"],
  ["Jupytext titles and options", '# %% Load data: step 1 tags=["a", "b"]\nx = 1\n\n# %% Intro [markdown] slideshow={"slide_type": "slide"}\n# Hi\n'],
];

// Hand-written files: serialize gives the closest canonical form, which then
// round-trips. Each case pins down one thing parse doesn't keep (#5, #22, #24).
const handWritten: [string, string, string][] = [
  ["extra whitespace between attributes", "# %%   pin=a.svg\t hide\nx\n", "# %% pin=a.svg hide\nx\n"],
  ["trailing whitespace on the marker", "# %% hide  \nx\n", "# %% hide\nx\n"],
  ["whitespace before [md]", "# %%  [md]\n# a\n", "# %% [md]\n# a\n"],
  ["missing separator", "a\n# %%\nx\n\n# %%\ny\n# %%\nz\n", "a\n\n# %%\nx\n\n# %%\ny\n\n# %%\nz\n"],
  ["`# ` for a blank markdown line", "# %% [md]\n# a\n# \n# b\n", "# %% [md]\n# a\n#\n# b\n"],
  ["final `#` without a newline", "# %% [md]\n# a\n#", "# %% [md]\n# a\n"],
  ["markdown line without the prefix", "# %% [md]\n#no space\nplain\n", "# %% [md]\n# #no space\n# plain\n"],
  ["marker as the last line without a newline", "# %%\na\n\n# %%", "# %%\na\n\n# %%\n"],
  [
    "mixed line endings drop the marker's CR and the CRLF separator (#24)",
    "# %% hide\r\nx\r\n\r\n# %%\nb\n",
    "# %% hide\nx\r\n\r\n\n# %%\nb\n",
  ],
];

describe("serialize(parse(t)) === t for files nb writes", () => {
  for (const [name, text] of canonical) {
    test(name, () => {
      const parsed = parse(text);
      expect(serialize(parsed)).toBe(text);
    });
    test(`${name} (CRLF)`, () => {
      const crlf = text.replaceAll("\n", "\r\n");
      expect(serialize(parse(crlf))).toBe(crlf);
    });
  }

  test("the iris example", async () => {
    const text = await Bun.file(new URL("../../../examples/iris/iris.nb.py", import.meta.url)).text();
    expect(serialize(parse(text))).toBe(text);
  });
});

describe("hand-written files come back as close as possible", () => {
  for (const [name, text, closest] of handWritten) {
    test(name, () => {
      const once = serialize(parse(text));
      expect(once).toBe(closest);
      expect(serialize(parse(once))).toBe(once);
    });
  }

  test("a blank `#` markdown line in a mixed file is written back as it was (#42)", () => {
    const text = "# %%\nx = 1\n\n# %% [md]\n# a\r\n#\r\n# b\n#\r";
    expect(serialize(parse(text))).toBe(text);
  });
});

describe("cells built in code", () => {
  const cell = (source: string, extra: Partial<Cell> = {}): Cell => ({
    kind: "code",
    source,
    attrs: [],
    hasMarker: true,
    ...extra,
  });

  test("a body that doesn't end in a newline gets one before the next cell", () => {
    expect(serialize({ cells: [cell("a"), cell("b")], eol: "\n" })).toBe("# %%\na\n\n# %%\nb");
  });

  test("a later cell without a marker gets a plain one", () => {
    const cells = [cell("a\n", { hasMarker: false }), cell("b\n", { hasMarker: false })];
    expect(serialize({ cells, eol: "\n" })).toBe("a\n\n# %%\nb\n");
  });

  test("a first cell without a marker gets one when it is markdown or has attrs or a title", () => {
    const mdLead = cell("a\n", { kind: "md", hasMarker: false });
    const attrLead = cell("x\n", { hasMarker: false, attrs: [makeAttr("hide", null)] });
    const titleLead = cell("x\n", { hasMarker: false, title: "Load" });
    expect(serialize({ cells: [mdLead], eol: "\n" })).toBe("# %% [md]\n# a\n");
    expect(serialize({ cells: [attrLead], eol: "\n" })).toBe("# %% hide\nx\n");
    expect(serialize({ cells: [titleLead], eol: "\n" })).toBe("# %% Load\nx\n");
  });

  test("a notebook with `bom` starts with one, before the first line of either ending", () => {
    expect(serialize({ cells: [cell("x\n")], eol: "\r\n", bom: true })).toBe("\uFEFF# %%\r\nx\r\n");
    expect(serialize({ cells: [], eol: "\n", bom: true })).toBe("\uFEFF");
    expect(serialize({ cells: [cell("x\n")], eol: "\n", bom: false })).toBe("# %%\nx\n");
  });

  test("new markdown cells are written with [md]", () => {
    expect(serialize({ cells: [cell("Hi\n", { kind: "md" })], eol: "\n" })).toBe("# %% [md]\n# Hi\n");
  });

  test("a stale raw loses to value; a matching raw keeps its spelling (#6)", () => {
    const stale: MarkerAttr = { key: "pin", value: "new name.svg", raw: "pin=old.svg" };
    const kept: MarkerAttr = { key: "pin", value: "a.svg", raw: "pin='a.svg'" };
    expect(serialize({ cells: [cell("x\n", { attrs: [stale] })], eol: "\n" })).toBe('# %% pin="new name.svg"\nx\n');
    expect(serialize({ cells: [cell("x\n", { attrs: [kept] })], eol: "\n" })).toBe("# %% pin='a.svg'\nx\n");
  });

  test("CRLF output turns every line break into CRLF, once", () => {
    expect(serialize({ cells: [cell("a\r\nb\n")], eol: "\r\n" })).toBe("# %%\r\na\r\nb\r\n");
  });

  test("a code line that would read back as a marker throws", () => {
    expect(() => serialize({ cells: [cell("x\n# %% y\n")], eol: "\n" })).toThrow(/Cell 1 has a line that would read back as a cell marker/);
    expect(() => serialize({ cells: [cell("# %%", { hasMarker: false })], eol: "\n" })).toThrow(/Cell 1/);
  });

  test("a markdown line starting with %% throws instead of opening a cell (#21)", () => {
    const md = cell("Intro\n%% not a marker\n", { kind: "md" });
    expect(() => serialize({ cells: [cell("x\n"), md], eol: "\n" })).toThrow(/Cell 2 .*"# %% not a marker"/);
    // `%%time` is not followed by whitespace, so it's safe.
    expect(serialize({ cells: [cell("%%time\n", { kind: "md" })], eol: "\n" })).toBe("# %% [md]\n# %%time\n");
  });
});

describe("marker attributes", () => {
  test("makeAttr spells values so parseMarker reads them back (#9)", () => {
    const values = ["a.svg", "a b", "", 'say "hi"', "it's", "C:\\figs\\", "\\\"", "tab\there", "é ü", "a\rb", "='\""];
    for (const value of values) {
      const attr = makeAttr("k", value);
      const read = parseMarker(`# %% ${attr.raw}`);
      expect(read).toEqual({ ok: true, kind: "code", attrs: [attr] });
    }
    expect(makeAttr("hide", null)).toEqual({ key: "hide", value: null, raw: "hide" });
    expect(makeAttr("pin", "a.svg").raw).toBe('pin="a.svg"');
    expect(makeAttr("pin", "C:\\figs\\").raw).toBe('pin="C:\\\\figs\\\\"');
    expect(makeAttr("pin", "C:\\my figs\\").raw).toBe('pin="C:\\\\my figs\\\\"');
  });

  test("makeAttr rejects what a marker line can't hold", () => {
    expect(() => makeAttr("pin", null)).toThrow(/"pin" needs a non-empty value/);
    expect(() => makeAttr("name", "")).toThrow(/"name" needs a non-empty value/);
    expect(() => makeAttr("hide", "1")).toThrow(/"hide" is a flag/);
    expect(() => makeAttr("skip", "")).toThrow(/"skip" is a flag/);
    expect(() => makeAttr("bad key", "x")).toThrow(/can't be a marker attribute key/);
    expect(() => makeAttr("1st", "x")).toThrow(/can't be a marker attribute key/);
    expect(() => makeAttr("k", "a\nb")).toThrow(/line break/);
  });

  test("formatAttr keeps raw only when it reads back as the same key and value", () => {
    expect(formatAttr({ key: "pin", value: "a.svg", raw: "pin='a.svg'" })).toBe("pin='a.svg'");
    expect(formatAttr({ key: "pin", value: "b.svg", raw: "pin='a.svg'" })).toBe('pin="b.svg"');
    expect(formatAttr({ key: "name", value: "x", raw: "pin=x" })).toBe('name="x"');
    expect(formatAttr({ key: "k", value: "a", raw: "k=a extra" })).toBe('k="a"');
    // raw must be exactly one attribute token, with nothing around it.
    expect(formatAttr({ key: "x", value: null, raw: "[md] x" })).toBe("x");
    expect(formatAttr({ key: "x", value: null, raw: "x\n" })).toBe("x");
    expect(formatAttr({ key: "x", value: null, raw: " x" })).toBe("x");
  });

  test("property: any single-line value round-trips through makeAttr", () => {
    const random = rng(7);
    const chars = ["a", "Z", "0", " ", "\t", '"', "'", "\\", "=", "#", "%", "é", "😀", "\r", "["];
    for (let n = 0; n < 2000; n++) {
      let value = "";
      const length = Math.floor(random() * 8);
      for (let i = 0; i < length; i++) value += pick(random, chars);
      const attr = makeAttr("key", value);
      expect(parseMarker(`# %% ${attr.raw}`)).toEqual({ ok: true, kind: "code", attrs: [attr] });
    }
  });
});

// Generated notebooks: whatever nb can hold either serializes to text that
// parses back to the same cells and re-serializes byte for byte, or (only
// when a body line would read as a marker) throws.
describe("property: generated notebooks", () => {
  const codeLines = ["x = 1", "", "    pass", "# comment", "#%%", "# %%%", "    # %% indented", "s = 'a b'", "é😀", "a\rb", "# %% oops"];
  const mdLines = ["# Title", "", "text", "  - item", "%%time", "%% oops", "#", "# %% x", "é😀"];
  const invalidMarkers = ["# %% pin=", "# %% [mdx]", "# %% hide=1"];
  const titles = ["Load data", "Step 1: clean", "skip setup", 'Plot "iris", then save', "Where to pin"];

  function source(random: () => number, lines: string[], last: boolean): string {
    const count = Math.floor(random() * 4);
    const body: string[] = [];
    for (let i = 0; i < count; i++) body.push(pick(random, lines));
    let text = body.map((l) => `${l}\n`).join("");
    // Only the last cell can end without a newline.
    if (last && text !== "" && random() < 0.3) text = text.slice(0, -1);
    return text;
  }

  function attrs(random: () => number): MarkerAttr[] {
    const out: MarkerAttr[] = [];
    if (random() < 0.3) out.push(makeAttr("pin", pick(random, ["a.svg", "figs/a b.png", 'q"uote.svg', "C:\\x\\"])));
    if (random() < 0.2) out.push({ key: "name", value: "load", raw: "name='load'" });
    if (random() < 0.2) out.push(makeAttr("hide", null));
    if (random() < 0.1) out.push({ key: "tags", value: '["a", "b c"]', raw: 'tags=["a", "b c"]' });
    if (random() < 0.2) out.push(makeAttr("owner", pick(random, ["", "ana", "a b", "it's"])));
    if (random() < 0.1) out.push({ key: "pin", value: "fresh.svg", raw: "pin=stale.svg" });
    return out;
  }

  function title(random: () => number): { title?: string } {
    return random() < 0.2 ? { title: pick(random, titles) } : {};
  }

  function notebook(random: () => number): { cells: Cell[]; eol: Eol; bom: boolean } {
    const count = 1 + Math.floor(random() * 5);
    const cells: Cell[] = [];
    for (let i = 0; i < count; i++) {
      const last = i === count - 1;
      const roll = random();
      if (i === 0 && roll < 0.2 && (count > 1 || random() < 0.5)) {
        let text = source(random, codeLines, last);
        if (count === 1 && text === "") text = "x\n"; // an empty file has no cells
        cells.push({ kind: "code", source: text, attrs: [], hasMarker: false });
      } else if (roll < 0.3) {
        const md: Cell = { kind: "md", source: source(random, mdLines, last), attrs: attrs(random), hasMarker: true, ...title(random) };
        cells.push(random() < 0.3 ? { ...md, mdTag: "[markdown]" } : md);
      } else if (roll < 0.35) {
        const marker = pick(random, invalidMarkers);
        cells.push({ kind: "code", source: source(random, codeLines, last), attrs: [], hasMarker: true, invalidMarker: marker });
      } else {
        cells.push({ kind: "code", source: source(random, codeLines, last), attrs: attrs(random), hasMarker: true, ...title(random) });
      }
    }
    return { cells, eol: random() < 0.3 ? "\r\n" : "\n", bom: random() < 0.2 };
  }

  /** Whether a body line of this cell would be written as a marker line. */
  function unsafe(cell: Cell, index: number): boolean {
    const marked = cell.hasMarker || index > 0 || cell.kind === "md" || cell.attrs.length > 0;
    const prefixed = cell.kind === "md" && cell.invalidMarker === undefined && marked;
    return cell.source.split("\n").some((line) => isMarkerLine(prefixed && line !== "" ? `# ${line}` : line));
  }

  /** The cells parse should give back: canonical attrs, CRs folded in CRLF files. */
  function expected(cells: Cell[], eol: Eol): Cell[] {
    return cells.map((cell) => {
      const fold = (s: string): string => (eol === "\r\n" ? s.replaceAll("\r\n", "\n") : s);
      const out: Cell = {
        kind: cell.kind,
        source: fold(cell.source),
        attrs: cell.attrs.map((a) => ({ key: a.key, value: a.value, raw: formatAttr(a) })),
        hasMarker: cell.hasMarker,
        ...(cell.title === undefined ? {} : { title: cell.title }),
      };
      if (cell.invalidMarker !== undefined) return { ...out, invalidMarker: cell.invalidMarker };
      return cell.kind === "md" && cell.mdTag !== undefined ? { ...out, mdTag: cell.mdTag } : out;
    });
  }

  test("round-trip or throw, over 3000 notebooks", () => {
    const random = rng(42);
    let written = 0;
    let refused = 0;
    for (let n = 0; n < 3000; n++) {
      const nb = notebook(random);
      if (nb.cells.some(unsafe)) {
        expect(() => serialize(nb)).toThrow(/would read back as a cell marker/);
        refused++;
        continue;
      }
      const text = serialize(nb);
      const back = parse(text);
      expect(back.cells).toEqual(expected(nb.cells, nb.eol));
      expect(back.bom).toBe(nb.bom);
      expect(back.errors.length).toBe(nb.cells.filter((c) => c.invalidMarker !== undefined).length);
      expect(serialize(back)).toBe(text);
      written++;
    }
    // Both branches must actually be exercised.
    expect(written).toBeGreaterThan(1000);
    expect(refused).toBeGreaterThan(100);
  });
});

/** A small seeded PRNG (mulberry32), so failures reproduce. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, items: readonly T[]): T {
  const item = items[Math.floor(random() * items.length)];
  if (item === undefined) throw new Error("pick from an empty list");
  return item;
}

// A file as Jupytext writes it in the percent format: a YAML header as
// leading text, `[markdown]` cells with blank (`#`) and indented lines, and
// one blank line between cells (#10, #23).
const jupytext = [
  "# ---",
  "# jupyter:",
  "#   jupytext:",
  "#     text_representation:",
  "#       extension: .py",
  "#       format_name: percent",
  "#   kernelspec:",
  "#     display_name: Python 3",
  "#     name: python3",
  "# ---",
  "",
  "# %% [markdown]",
  "# # Iris",
  "#",
  "# Steps:",
  "#",
  "#   1. load",
  "#      the data",
  "#",
  "#     indented code block",
  "",
  "# %%",
  "import pandas as pd",
  "",
  "",
  "def load():",
  '    return pd.read_csv("iris.csv")',
  "",
  "# %% [markdown] hide",
  "# Done.",
  "",
].join("\n");

describe("Jupytext markdown alias", () => {
  test("a Jupytext percent file round-trips byte for byte", () => {
    const parsed = parse(jupytext);
    expect(parsed.errors).toEqual([]);
    expect(parsed.cells.map((c) => [c.kind, c.hasMarker, c.mdTag])).toEqual([
      ["code", false, undefined],
      ["md", true, "[markdown]"],
      ["code", true, undefined],
      ["md", true, "[markdown]"],
    ]);
    expect(parsed.cells[1]?.source).toBe("# Iris\n\nSteps:\n\n  1. load\n     the data\n\n    indented code block\n");
    expect(serialize(parsed)).toBe(jupytext);
    expect(serialize(parse(jupytext.replaceAll("\n", "\r\n")))).toBe(jupytext.replaceAll("\n", "\r\n"));
  });

  test("each cell keeps its spelling; new markdown cells use [md]", () => {
    const text = "# %% [markdown]\n# a\n\n# %% [md]\n# b\n";
    const parsed = parse(text);
    expect(serialize(parsed)).toBe(text);
    const added: Cell = { kind: "md", source: "c\n", attrs: [], hasMarker: true };
    expect(serialize({ cells: [...parsed.cells, added], eol: "\n" })).toBe(`${text}\n# %% [md]\n# c\n`);
  });

  test("a cell turned into code drops its markdown tag", () => {
    const [cell] = parse("# %% [markdown]\n# a\n").cells;
    if (cell === undefined) throw new Error("no cell");
    expect(serialize({ cells: [{ ...cell, kind: "code", source: "x = 1\n" }], eol: "\n" })).toBe("# %%\nx = 1\n");
  });

  test("Jupytext titles and options are written back unchanged, and their cells stay markdown (#46)", () => {
    for (const marker of ["# %% Load data", "# %% Load data: step 1", '# %% tags=["parameters"]', "# %% skip setup"]) {
      const text = `${marker}\nx = 1\n\n# %% [markdown]\n# a\n`;
      expect(serialize(parse(text))).toBe(text);
    }
    for (const marker of ['# %% [markdown] tags=["a"]', "# %% Notes, part 2 [markdown]", '# %% A "quoted" title [markdown] k={"a": [1, 2]}']) {
      const text = `${marker}\n# a\n#\n# b\n`;
      const parsed = parse(text);
      expect(parsed.errors).toEqual([]);
      expect(parsed.cells.map(({ kind, source }) => [kind, source])).toEqual([["md", "a\n\nb\n"]]);
      expect(serialize(parsed)).toBe(text);
    }
  });

  test("a title doesn't set skip, so the cell stays in run-all (#47)", () => {
    const [cell] = parse("# %% skip setup\nx = 1\n").cells;
    if (cell === undefined) throw new Error("no cell");
    expect(hasAttr(cell, "skip")).toBe(false);
  });

  test("a pin goes after the title, and a flag after it stays a flag once the pin is gone", () => {
    const [cell] = parse('# %% Load data: step 1 pin="a.svg" hide\nx = 1\n').cells;
    if (cell === undefined) throw new Error("no cell");
    const unpinned = serialize({ cells: [{ ...cell, attrs: withPin(cell.attrs, null, null) }], eol: "\n" });
    expect(unpinned).toBe("# %% Load data: step 1 hide\nx = 1\n");
    expect(parse(unpinned).cells[0]?.attrs).toEqual([makeAttr("hide", null)]);
    const repinned = serialize({ cells: [{ ...cell, attrs: withPin(cell.attrs, "b.svg", null) }], eol: "\n" });
    expect(repinned).toBe('# %% Load data: step 1 pin="b.svg" hide\nx = 1\n');
  });
});
