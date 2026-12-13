// What a markdown cell's live preview draws, hides and leaves as typed, line by line.
import { expect, test } from "bun:test";
import { EditorState } from "@codemirror/state";
import { previewOf } from "../src/live-markdown.ts";

/** Every decoration of `doc` with the caret on `caretLines`, in order, as `line N class`, `mark "text" class`, `hide "text"`, `table "text"` or `bullet "text"`. */
function shown(doc: string, caretLines: readonly number[] = []): string[] {
  const state = EditorState.create({ doc });
  const found: string[] = [];
  // `iter`, as `between` lists each layer of overlapping ranges in turn.
  for (const at = previewOf(state, new Set(caretLines)).iter(); at.value !== null; at.next()) {
    const { from, to, value } = at;
    const text = JSON.stringify(doc.slice(from, to));
    const { spec } = value;
    if (spec.widget !== undefined) found.push(`${spec.block === true ? "table" : "bullet"} ${text}`);
    else if (!value.point) found.push([`mark ${text} ${spec.class}`, spec.attributes?.["data-href"]].filter(Boolean).join(" "));
    else if (from < to) found.push(`hide ${text}`);
    else found.push(`line ${state.doc.lineAt(from).number} ${spec.class}`);
  }
  return found;
}

test("heading marks hide off the caret line and the size stays", () => {
  const doc = "# Title ##\n\n## Sub\n#### Four";
  const below = ["line 3 md-h2", 'hide "## "', "line 4 md-h4", 'hide "#### "'];
  expect(shown(doc)).toEqual(["line 1 md-h1", 'hide "# "', 'hide "##"', ...below]);
  expect(shown(doc, [1])).toEqual(["line 1 md-h1", ...below]);
});

test("emphasis and code keep their style and hide their delimiters", () => {
  const doc = "*a* **b** _c_ __d__ `e` *f `g`*";
  expect(shown(doc)).toEqual([
    'hide "*"', 'mark "*a*" md-em', 'hide "*"',
    'hide "**"', 'mark "**b**" md-strong', 'hide "**"',
    'hide "_"', 'mark "_c_" md-em', 'hide "_"',
    'hide "__"', 'mark "__d__" md-strong', 'hide "__"',
    'hide "`"', 'mark "`e`" md-code-span', 'hide "`"',
    'hide "*"', 'mark "*f `g`*" md-em', 'hide "`"', 'mark "`g`" md-code-span', 'hide "`"', 'hide "*"',
  ]);
  expect(shown(doc, [1])).toEqual([
    'mark "*a*" md-em', 'mark "**b**" md-strong', 'mark "_c_" md-em', 'mark "__d__" md-strong',
    'mark "`e`" md-code-span', 'mark "*f `g`*" md-em', 'mark "`g`" md-code-span',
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

test("bullets are drawn, numbers are typed, quotes are indented", () => {
  const doc = "- a\n* b\n+ c\n1. d\n> e";
  expect(shown(doc)).toEqual(['bullet "-"', 'bullet "*"', 'bullet "+"', "line 5 md-quote", 'hide "> "']);
  expect(shown(doc, [1, 5])).toEqual(['bullet "*"', 'bullet "+"', "line 5 md-quote"]);
});

test("top-level code blocks are drawn and their text is not markdown", () => {
  const doc = "```py\n# not *x*\n```\n\n    indented";
  expect(shown(doc)).toEqual(["line 1 md-code", 'hide "```py"', "line 2 md-code", "line 3 md-code", 'hide "```"', "line 5 md-code"]);
  expect(shown(doc, [1])).toEqual(["line 1 md-code", "line 2 md-code", "line 3 md-code", 'hide "```"', "line 5 md-code"]);
  expect(shown("- a\n\n  ```\n  x\n  ```")).toEqual(['bullet "-"']);
});

test("a top-level table is one block until the caret enters it", () => {
  const doc = "| a |\n|-|\n| *1* |\n\nafter";
  expect(shown(doc)).toEqual(['table "| a |\\n|-|\\n| *1* |"']);
  expect(shown(doc, [2])).toEqual([]);
  expect(shown("> | a |\n> |-|\n> | 1 |")).toEqual(["line 1 md-quote", 'hide "> "', "line 2 md-quote", 'hide "> "', "line 3 md-quote", 'hide "> "']);
});

test("everything else is left as typed", () => {
  const doc = "![i](https://x.com/y.png) [r][ref] <https://x.com> https://x.com ~~s~~ <b>x</b> \\*e\\* &amp;\n\nTitle\n===\n\n---\n\n- [x] done\n\n[ref]: https://x.com";
  expect(shown(doc)).toEqual(['bullet "-"']);
  expect(shown("")).toEqual([]);
});
