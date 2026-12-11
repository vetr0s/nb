import { describe, expect, test } from "bun:test";
import {
  isMarkerLine,
  markerLine,
  parseMarker,
  parseSize,
  withPin,
  type CellKind,
  type MarkerAttr,
  type MarkerError,
} from "../src/index.ts";

// Expected values are built from the Cell model's own types, so these tests
// pin down what parse hands to `Cell.attrs` and `Cell.kind`.
function attr(key: string, value: string | null, raw: string): MarkerAttr {
  return { key, value, raw };
}

type Ok = { kind: CellKind; attrs: MarkerAttr[]; mdTag?: "[markdown]" };

const valid: [string, string, Ok][] = [
  // forms
  ["bare marker", "# %%", { kind: "code", attrs: [] }],
  ["trailing space", "# %%   ", { kind: "code", attrs: [] }],
  ["tab separator", "# %%\thide", { kind: "code", attrs: [attr("hide", null, "hide")] }],
  ["trailing CR from a CRLF file", "# %% hide\r", { kind: "code", attrs: [attr("hide", null, "hide")] }],
  ["markdown", "# %% [md]", { kind: "md", attrs: [] }],
  ["markdown with attrs", "# %% [md] name=intro", { kind: "md", attrs: [attr("name", "intro", "name=intro")] }],
  ["Jupytext markdown", "# %% [markdown]", { kind: "md", attrs: [], mdTag: "[markdown]" }],
  [
    "Jupytext markdown with attrs",
    "# %% [markdown] name=intro hide",
    { kind: "md", attrs: [attr("name", "intro", "name=intro"), attr("hide", null, "hide")], mdTag: "[markdown]" },
  ],
  // A Jupytext title of plain words reads as unknown flags (#19).
  ["Jupytext title of plain words", "# %% Load data", { kind: "code", attrs: [attr("Load", null, "Load"), attr("data", null, "data")] }],
  ["bare flag", "# %% skip", { kind: "code", attrs: [attr("skip", null, "skip")] }],
  ["bare value", "# %% name=load", { kind: "code", attrs: [attr("name", "load", "name=load")] }],
  [
    "brief example",
    '# %% pin="figures/petal.svg" hide',
    {
      kind: "code",
      attrs: [attr("pin", "figures/petal.svg", 'pin="figures/petal.svg"'), attr("hide", null, "hide")],
    },
  ],
  [
    "all four known keys",
    "# %% pin=a.svg name=b hide skip",
    {
      kind: "code",
      attrs: [
        attr("pin", "a.svg", "pin=a.svg"),
        attr("name", "b", "name=b"),
        attr("hide", null, "hide"),
        attr("skip", null, "skip"),
      ],
    },
  ],
  ["extra spaces between attrs", "# %%  hide    skip ", {
    kind: "code",
    attrs: [attr("hide", null, "hide"), attr("skip", null, "skip")],
  }],
  // quoting
  ["double quotes with space", '# %% pin="a b.svg"', { kind: "code", attrs: [attr("pin", "a b.svg", 'pin="a b.svg"')] }],
  ["single quotes", "# %% pin='a b.svg'", { kind: "code", attrs: [attr("pin", "a b.svg", "pin='a b.svg'")] }],
  ["other quote inside", `# %% name="it's"`, { kind: "code", attrs: [attr("name", "it's", `name="it's"`)] }],
  ["escaped quote", '# %% name="say \\"hi\\""', { kind: "code", attrs: [attr("name", 'say "hi"', 'name="say \\"hi\\""')] }],
  ["escaped backslash", '# %% name="a\\\\"', { kind: "code", attrs: [attr("name", "a\\", 'name="a\\\\"')] }],
  ["other backslashes kept", '# %% pin="C:\\figs\\a.svg"', {
    kind: "code",
    attrs: [attr("pin", "C:\\figs\\a.svg", 'pin="C:\\figs\\a.svg"')],
  }],
  ["empty quoted unknown value", '# %% note=""', { kind: "code", attrs: [attr("note", "", 'note=""')] }],
  ["= inside a value", "# %% note=a=b", { kind: "code", attrs: [attr("note", "a=b", "note=a=b")] }],
  ["# inside a value", "# %% note=#1", { kind: "code", attrs: [attr("note", "#1", "note=#1")] }],
  // unknown keys keep order and spelling
  [
    "unknown keys preserved in order",
    "# %% owner=ana hide x-tag='q 1' _flag",
    {
      kind: "code",
      attrs: [
        attr("owner", "ana", "owner=ana"),
        attr("hide", null, "hide"),
        attr("x-tag", "q 1", "x-tag='q 1'"),
        attr("_flag", null, "_flag"),
      ],
    },
  ],
  ["unknown flag", "# %% draft", { kind: "code", attrs: [attr("draft", null, "draft")] }],
  ["repeated key kept twice", "# %% name=a name=b", {
    kind: "code",
    attrs: [attr("name", "a", "name=a"), attr("name", "b", "name=b")],
  }],
  ["keys are case-sensitive", "# %% Hide=yes", { kind: "code", attrs: [attr("Hide", "yes", "Hide=yes")] }],
];

describe("parseMarker: valid markers", () => {
  test.each(valid)("%s: %s", (_name, line, want) => {
    expect(parseMarker(line)).toEqual({ ok: true, ...want });
  });
});

// [name, line, column where the problem starts, a phrase from the message]
const malformed: [string, string, number, string][] = [
  ["unclosed double quote", '# %% pin="a.svg', 9, "Unclosed"],
  ["unclosed single quote", "# %% pin='a.svg hide", 9, "Unclosed"],
  ["escaped closing quote never closes", '# %% name="a\\"', 10, "Unclosed"],
  ["unknown key with empty value suggests quoting", "# %% note=", 5, 'note=""'],
  ["empty value before next attr", "# %% note= hide", 5, "has no value"],
  ["flag with empty value", "# %% hide=", 5, '"hide" is a flag'],
  ["flag with empty value before next attr", "# %% skip= hide", 5, '"skip" is a flag'],
  ["value key with empty value", "# %% pin=", 5, '"pin" needs a value'],
  ["value key with empty value in md", "# %% [md] name=", 10, '"name" needs a value'],
  ["text after closing quote", '# %% pin="a"b', 12, "Separate marker attributes"],
  ["stray quote in bare value", '# %% pin=a"b', 10, "Stray quote"],
  ["missing key", "# %% =x", 5, "not a valid marker attribute"],
  ["key starts with digit", "# %% 1x=2", 5, "not a valid marker attribute"],
  ["bad key character", "# %% a.b=1", 6, "Separate marker attributes"],
  ["unknown cell type", "# %% [mdx]", 5, 'Unknown cell type "[mdx]"'],
  ["[markdown] glued to an attr", "# %% [markdown]hide", 5, 'Unknown cell type "[markdown]hide"'],
  ["[markdown] after an attr", "# %% hide [markdown]", 10, "not a valid marker attribute"],
  // Jupytext titles with punctuation and `[...]` options aren't nb attributes (#19).
  ["Jupytext title with punctuation", "# %% Load data: step 1", 14, "Separate marker attributes"],
  ["Jupytext tags option", '# %% tags=["a", "b"]', 11, "Stray quote"],
  ["Jupytext title before [markdown]", "# %% Intro [markdown]", 11, "not a valid marker attribute"],
  ["[md] glued to an attr", "# %% [md]hide", 5, "Unknown cell type"],
  ["[md] after an attr", "# %% hide [md]", 10, "not a valid marker attribute"],
  ["pin without value", "# %% pin", 5, '"pin" needs a value'],
  ["pin with empty value", '# %% pin=""', 5, '"pin" needs a value'],
  ["pin-size without value", "# %% pin=a.svg pin-size", 15, '"pin-size" needs a value'],
  ["name without value", "# %% [md] name", 10, '"name" needs a value'],
  ["hide with value", "# %% hide=true", 5, '"hide" is a flag'],
  ["skip with value", "# %% skip='yes'", 5, '"skip" is a flag'],
];

describe("parseMarker: malformed markers", () => {
  test.each(malformed)("%s: %s", (_name, line, column, phrase) => {
    const got = parseMarker(line) as MarkerError;
    expect(got.ok).toBe(false);
    expect(got.column).toBe(column);
    expect(got.message).toContain(phrase);
    expect(isMarkerLine(line)).toBe(true);
  });
});

const notMarkers: [string, string][] = [
  ["plain comment", "# a comment"],
  ["no space after #", "#%%"],
  ["extra percent", "# %%%"],
  ["text glued to marker", "# %%[md]"],
  ["indented", "    # %%"],
  ["code", "x = 1  # %%"],
  ["empty line", ""],
  ["# only", "#"],
];

describe("parseMarker: not markers", () => {
  test.each(notMarkers)("%s: %s", (_name, line) => {
    expect(parseMarker(line)).toBeNull();
    expect(isMarkerLine(line)).toBe(false);
  });
});

test("withPin sets, replaces and removes the pin", () => {
  const read = parseMarker("# %% hide pin='old.svg' pin-size=1x2 owner=ana pin=second.svg");
  if (read === null || !read.ok) throw new Error("expected a parsed marker");
  const pin = attr("pin", "a b.svg", 'pin="a b.svg"');
  const size = attr("pin-size", "800x500", 'pin-size="800x500"');
  const others = [attr("hide", null, "hide"), attr("owner", "ana", "owner=ana")];
  expect(withPin(read.attrs, "a b.svg", null)).toEqual([pin, ...others]);
  expect(withPin(read.attrs, "a b.svg", { width: 800, height: 500 })).toEqual([pin, size, ...others]);
  expect(withPin(read.attrs, null, null)).toEqual(others);
  expect(withPin([], "a b.svg", null)).toEqual([pin]);
});

test.each([
  ["800x500", { width: 800, height: 500 }],
  ["800 × 500", { width: 800, height: 500 }],
  [" 1x2 ", { width: 1, height: 2 }],
  ["0x5", null],
  ["5x0", null],
  ["800", null],
  ["800x500x2", null],
  ["8.5x5", null],
  ["-1x5", null],
  ["100000x1", null],
  ["big", null],
  ["", null],
])("parseSize reads a size: %j", (text, size) => {
  expect(parseSize(text)).toEqual(size);
});

test("a marker line can be written without the cell's text", () => {
  const attrs = [attr("pin", "a.svg", "pin='a.svg'"), attr("hide", null, "hide")];
  expect(markerLine({ kind: "code", attrs })).toBe("# %% pin='a.svg' hide");
});

test("raw is the exact source slice of each attribute", () => {
  const line = `# %% [md] pin='a b.svg'  owner="x \\" y" hide`;
  const got = parseMarker(line);
  if (got === null || !got.ok) throw new Error("expected a parsed marker");
  for (const a of got.attrs) expect(line).toContain(a.raw);
  expect(got.attrs.map((a) => a.raw).join(" ")).toBe(`pin='a b.svg' owner="x \\" y" hide`);
});

test("the fix suggested for an empty known-key value does not lead to another error", () => {
  for (const line of ["# %% hide=", "# %% skip=", "# %% pin=", "# %% name="]) {
    const got = parseMarker(line) as MarkerError;
    expect(got.ok).toBe(false);
    expect(got.message).not.toContain('=""');
  }
  expect(parseMarker("# %% hide")?.ok).toBe(true);
});
