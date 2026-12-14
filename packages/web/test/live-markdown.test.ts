// What a markdown cell's live preview draws, hides and leaves as typed, line by line.
import { expect, test } from "bun:test";
import { EditorState } from "@codemirror/state";
import { previewOf } from "../src/live-markdown.ts";

const WIDGETS: Readonly<Record<string, string>> = { TableWidget: "table", TaskBox: "box", SoftBreak: "space" };

/**
 * Every decoration of `doc` with the caret on `caretLines`, in order, as `line N class style`, `mark "text" class`,
 * `hide "text"`, `table "text"`, `box "text"` or `space "text"`.
 */
function shown(doc: string, caretLines: readonly number[] = []): string[] {
  const state = EditorState.create({ doc });
  const found: string[] = [];
  // `iter`, as `between` lists each layer of overlapping ranges in turn.
  for (const at = previewOf(state, new Set(caretLines)).iter(); at.value !== null; at.next()) {
    const { from, to, value } = at;
    const text = JSON.stringify(doc.slice(from, to));
    const { spec } = value;
    if (spec.widget !== undefined) found.push(`${WIDGETS[spec.widget.constructor.name]} ${text}`);
    else if (!value.point) found.push([`mark ${text} ${spec.class}`, spec.attributes?.["data-href"]].filter(Boolean).join(" "));
    else if (from < to) found.push(`hide ${text}`);
    else found.push([`line ${state.doc.lineAt(from).number} ${spec.class}`, spec.attributes?.style].filter(Boolean).join(" "));
  }
  return found;
}

test("heading marks hide off the caret line and the size stays", () => {
  const doc = "# Title ##\n\n## Sub\n#### Four";
  const below = ["line 2 md-blank md-gap-above-wide", "line 3 md-h2", 'hide "## "', "line 4 md-h4 md-gap-above-wide", 'hide "#### "'];
  expect(shown(doc)).toEqual(["line 1 md-h1", 'hide "# "', 'hide "##"', ...below]);
  expect(shown(doc, [1])).toEqual(["line 1 md-h1", ...below]);
});

test("emphasis, strikethrough and code keep their style and hide their delimiters", () => {
  const doc = "*a* **b** _c_ __d__ `e` *f `g`* ~~h~~";
  expect(shown(doc)).toEqual([
    'hide "*"', 'mark "*a*" md-em', 'hide "*"',
    'hide "**"', 'mark "**b**" md-strong', 'hide "**"',
    'hide "_"', 'mark "_c_" md-em', 'hide "_"',
    'hide "__"', 'mark "__d__" md-strong', 'hide "__"',
    'hide "`"', 'mark "`e`" md-code-span', 'hide "`"',
    'hide "*"', 'mark "*f `g`*" md-em', 'hide "`"', 'mark "`g`" md-code-span', 'hide "`"', 'hide "*"',
    'hide "~~"', 'mark "~~h~~" md-del', 'hide "~~"',
  ]);
  expect(shown(doc, [1])).toEqual([
    'mark "*a*" md-em', 'mark "**b**" md-strong', 'mark "_c_" md-em', 'mark "__d__" md-strong',
    'mark "`e`" md-code-span', 'mark "*f `g`*" md-em', 'mark "`g`" md-code-span', 'mark "~~h~~" md-del',
  ]);
});

test("only web and mail links are links, and every inline link hides its syntax", () => {
  const doc = '[a](https://x.com "t") [b](javascript:alert(1)) [c](mailto:m@x.com) [d](HTTP://X.COM)';
  expect(shown(doc)).toEqual([
    'hide "["', 'mark "a" md-link https://x.com', 'hide "](https://x.com \\"t\\")"',
    'hide "["', 'hide "](javascript:alert(1))"',
    'hide "["', 'mark "c" md-link mailto:m@x.com', 'hide "](mailto:m@x.com)"',
    'hide "["', 'mark "d" md-link HTTP://X.COM', 'hide "](HTTP://X.COM)"',
  ]);
  expect(shown(doc, [1])).toEqual([]);
});

test("list lines are list items with the browser's markers, nested and numbered as marked numbers them", () => {
  const doc = "- a\n  - b\n    - c\n- [x] d\n\n10. e\n11. f";
  const two = ["line 2 md-list md-circle --depth: 2", 'hide "  - "'];
  const four = ["line 4 md-list --depth: 1", 'hide "- "', 'box "[x]"'];
  const rest = [
    "line 5 md-blank md-gap-above",
    "line 6 md-list md-decimal --depth: 1; counter-set: list-item 10", 'hide "10. "',
    "line 7 md-list md-decimal --depth: 1; counter-set: list-item 11", 'hide "11. "',
  ];
  const one = ["line 1 md-list md-disc --depth: 1", 'hide "- "'];
  const three = ["line 3 md-list md-square --depth: 3", 'hide "    - "'];
  expect(shown(doc)).toEqual([...one, ...two, ...three, ...four, ...rest]);
  expect(shown(doc, [2, 4])).toEqual([...one, ...three, ...rest]);
  expect(shown("1. a\n1. b")).toEqual([
    "line 1 md-list md-decimal --depth: 1; counter-set: list-item 1", 'hide "1. "',
    "line 2 md-list md-decimal --depth: 1; counter-set: list-item 2", 'hide "1. "',
  ]);
});

test("a paragraph's lines join as marked joins them, apart from a caret line or a hard break", () => {
  const doc = "One\n  two\n<script>x</script>\n\n> q\n> r\n\nhard  \nbreak";
  const quote = ["line 5 md-quote", 'hide "> "', 'space "\\n"', 'hide "> "'];
  const joined = ['space "\\n"', 'hide "  "', 'space "\\n"'];
  expect(shown(doc)).toEqual([...joined, "line 4 md-blank md-gap-above", ...quote, "line 7 md-blank md-gap-above"]);
  expect(shown(doc, [2])).toEqual(["line 4 md-blank md-gap-above", ...quote, "line 7 md-blank md-gap-above"]);
  expect(shown(doc, [6])).toEqual([...joined, "line 4 md-blank md-gap-above", "line 5 md-quote", 'hide "> "', "line 6 md-quote", "line 7 md-blank md-gap-above"]);
  expect(shown("- a\n  b\n\n  c")).toEqual([
    "line 1 md-list md-disc --depth: 1", 'hide "- "', 'space "\\n"', 'hide "  "', "line 3 md-blank md-gap-above", "line 4 md-list --depth: 1", 'hide "  "',
  ]);
  // A gap below a joined paragraph goes on the line it is drawn as.
  expect(shown("a\nb\n```\nx\n```")).toEqual([
    "line 1 md-gap-below", 'space "\\n"', "line 3 md-code md-code-first md-blank", 'hide "```"', "line 4 md-code", "line 5 md-code md-code-last md-blank", 'hide "```"',
  ]);
});

test("top-level code blocks are drawn and their text is not markdown", () => {
  const doc = "```py\n# not *x*\n```\n\n    indented";
  const rest = ["line 2 md-code", "line 3 md-code md-code-last md-blank", 'hide "```"', "line 4 md-blank md-gap-above", "line 5 md-code md-code-first md-code-last"];
  expect(shown(doc)).toEqual(["line 1 md-code md-code-first md-blank", 'hide "```py"', ...rest]);
  expect(shown(doc, [1])).toEqual(["line 1 md-code md-code-first", ...rest]);
  expect(shown("- a\n\n  ```\n  x\n  ```")).toEqual(["line 1 md-list md-disc --depth: 1", 'hide "- "', "line 2 md-blank md-gap-above"]);
});

test("a top-level table is one block until the caret enters it", () => {
  const doc = "| a |\n|-|\n| *1* |\n\nafter";
  const table = 'table "| a |\\n|-|\\n| *1* |"';
  expect(shown(doc)).toEqual([table, "line 4 md-blank md-gap-above"]);
  expect(shown(doc, [2])).toEqual(["line 4 md-blank md-gap-above"]);
  expect(shown(doc, [4])).toEqual([table]);
  expect(shown("> | a |\n> |-|\n> | 1 |")).toEqual(["line 1 md-quote", 'hide "> "', "line 2 md-quote", 'hide "> "', "line 3 md-quote", 'hide "> "']);
});

test("a rule is a line, and blank lines shrink to the gaps between blocks", () => {
  const doc = "Text ~~s~~\n```\nx\n```\nafter\n\n\n---\nend\n";
  const above = ["line 1 md-gap-below", 'hide "~~"', 'mark "~~s~~" md-del', 'hide "~~"'];
  const code = ["line 2 md-code md-code-first md-blank", 'hide "```"', "line 3 md-code", "line 4 md-code md-code-last md-blank", 'hide "```"'];
  const blank = ["line 5 md-gap-above", "line 6 md-blank md-gap-above-wide", "line 7 md-blank"];
  const below = ["line 9 md-gap-above-wide", "line 10 md-blank"];
  expect(shown(doc)).toEqual([...above, ...code, ...blank, "line 8 md-hr md-blank", 'hide "---"', ...below]);
  expect(shown(doc, [8])).toEqual([...above, ...code, ...blank, ...below]);
  expect(shown("\n# H")).toEqual(["line 1 md-blank", "line 2 md-h1", 'hide "# "']);
});

test("everything else is left as typed", () => {
  const doc = "![i](https://x.com/y.png) [r][ref] <https://x.com> https://x.com <b>x</b> \\*e\\* &amp;\n\nTitle\n===\n\n[ref]: https://x.com";
  expect(shown(doc)).toEqual(["line 2 md-blank md-gap-above", "line 5 md-blank md-gap-above"]);
  expect(shown("")).toEqual([]);
  expect(shown("\n\n")).toEqual([]);
});
