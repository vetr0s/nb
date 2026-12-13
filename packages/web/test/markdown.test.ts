// What a markdown cell's source renders as. It goes into the app's own page, so a notebook's text must never be code there.
import { expect, spyOn, test } from "bun:test";
import { Lexer } from "marked";
import { blockSpan, renderMarkdown } from "../src/markdown.ts";

test("markdown renders as HTML", () => {
  expect(renderMarkdown("# Iris *quick* look\nPetal\nsizes.\n")).toBe("<h1>Iris <em>quick</em> look</h1>\n<p>Petal\nsizes.</p>\n");
  expect(renderMarkdown("|a|\n|-|\n|1|\n")).toContain("<td>1</td>");
  expect(renderMarkdown("")).toBe("");
});

test("an element that markdown renders at the top level is found in the source by its place", () => {
  const source = "\n# Title\n\nOne\ntwo.  \n\n[x]: https://example.com\n\n- a\n\n- b\n\n<i>\n\n| a |\n|-|\n| 1 |\n\n```\ncode\n```\n";
  const blocks = ["# Title", "One\ntwo.  ", "- a\n\n- b", "<i>", "| a |\n|-|\n| 1 |", "```\ncode\n```", undefined];
  expect(blocks.map((_, index) => blockSpan(source, index)).map((span) => span && source.slice(span.from, span.to))).toEqual(blocks);
  expect(blockSpan(source, -1)).toBeUndefined();
  expect(blockSpan("", 0)).toBeUndefined();
  // A link definition and blank lines render no element, so they have no place.
  expect(renderMarkdown("[x]: https://example.com\n\n\n\nOne.")).toBe("<p>One.</p>\n");
});

test("a block's shown lines start after a code fence, which shows no row", () => {
  const source = "One.\n\n```py\nc1 = 1\n```\n\n~~~\n~~~\n\n    indented\n\n```";
  const shown = ["One.", "c1 = 1\n```", "~~~", "    indented", "```"];
  expect(shown.map((_, index) => blockSpan(source, index)!).map(({ top, to }) => source.slice(top, to))).toEqual(shown);
});

test("a code block or table inside a list or quote is found by its place among the block's", () => {
  const source = [
    "One.", "", "- item", "  ```", "  c1 = 1", "  ```", "-", "  ```", "  b1 = 1", "  ```", "", "- loose", "", "",
    "      indented", "  > x", "  >", "  > | a |", "  > |-|", "  > - nested", "  >   ~~~py", "  >   d1 = 1", "", "> ```", "> q1 = 1", "> ```",
  ].join("\n");
  const firstLine = (block: number, part: number): string | undefined => {
    const span = blockSpan(source, block, part);
    return span && source.slice(span.top).split("\n")[0];
  };
  // The block itself comes first, then what it holds in the order it is shown.
  expect(renderMarkdown(source).match(/<(pre|table)>/g)).toEqual(["<pre>", "<pre>", "<pre>", "<table>", "<pre>", "<pre>"]);
  expect([0, 1, 2, 3, 4, 5, 6].map((part) => firstLine(1, part))).toEqual(
    ["- item", "  c1 = 1", "  b1 = 1", "      indented", "  > | a |", "  >   d1 = 1", undefined],
  );
  expect([0, 1, 2].map((part) => firstLine(2, part))).toEqual(["> ```", "> q1 = 1", undefined]);
  expect([0, 1].map((part) => firstLine(0, part))).toEqual(["One.", undefined]);
  expect(blockSpan(source, 1, 5)).toEqual({ ...blockSpan(source, 1)!, top: source.indexOf("  >   d1"), after: source.indexOf("\n\n> ```") + 1 });
  // Text below a part is found from the line after that part's last, as its fences and rows aren't lines.
  const lineAfter = (part: number): number => source.slice(0, blockSpan(source, 1, part)!.after).split("\n").length - 1;
  expect([1, 2, 3, 4, 5].map(lineAfter)).toEqual([6, 11, 15, 19, 22]);
});

test("text below a part inside a list or quote is found from the first line that shows a row, not a blank or `>` line", () => {
  const source = [
    "- item", "", "  ```", "  c1 = 1", "  ```", "", "  more", "", "- after", "",
    "> ```", "> q1 = 1", "> ```", ">", "> | a |", "> |-|", "> | 1 |", "  >  ", "> after",
  ].join("\n");
  expect(renderMarkdown(source).match(/<(pre|table)>/g)).toEqual(["<pre>", "<pre>", "<table>"]);
  const lineAfter = (block: number, part: number): string => source.slice(blockSpan(source, block, part)!.after).split("\n")[0]!;
  expect([lineAfter(0, 1), lineAfter(1, 1), lineAfter(1, 2)]).toEqual(["  more", "> | a |", "> after"]);
});

test("raw HTML shows as text", () => {
  const sources = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "a <b onclick=alert(1)>b</b>",
    "<div>\n\n<style>*{}</style>\n\n</div>",
    "<!-- note -->",
    "- <iframe src=x></iframe>",
    "# <svg/onload=alert(1)>",
    "| <i> |\n|-|\n| <i> |",
    "```<i>\n<i>\n```",
    "`<i>`",
    "[<i>](https://example.com)",
    "<pre><code>`<i>`",
  ];
  for (const source of sources) {
    const html = renderMarkdown(source);
    expect(html).toContain("&lt;");
    expect(html).not.toMatch(/<\/?(script|img|b|div|style|!--|iframe|svg|i)[\s>/-]/);
  }
});

test("a link to the web opens in a new tab, and one to anything else is only its text", () => {
  for (const [source, href] of [
    ["[a *b*](https://example.com)", "https://example.com"],
    ["[a](HTTP://example.com)", "HTTP://example.com"],
    ["https://example.com", "https://example.com"],
    ["me@example.com", "mailto:me@example.com"],
  ]) {
    expect(renderMarkdown(source!)).toContain(`<a target="_blank" rel="noreferrer" href="${href}"`);
  }
  for (const source of [
    "[text](javascript:alert(1))",
    "[text](  JaVaScRiPt:alert(1))",
    "[text](&#106;avascript:alert(1))",
    "[text](<java\tscript:alert(1)>)",
    "[text](data:text/html,x)",
    "[text](data/iris.csv)",
    "[text](#there)",
    "[text]\n\n[text]: vbscript:x",
  ]) {
    expect(renderMarkdown(source)).toBe("<p>text</p>\n");
  }
  expect(renderMarkdown("<javascript:alert(1)>")).toBe("<p>javascript:alert(1)</p>\n");
});

test("markdown nested too deep for marked shows its source as text, and a click in it finds no block", () => {
  // marked recurses once per level. Bun overflows at about 9,000 levels on macOS, and Chrome at 3,000.
  const source = `${">".repeat(30_000)} <b>x</b>`;
  expect(renderMarkdown(source)).toBe(`<pre><code>${"&gt;".repeat(30_000)} &lt;b&gt;x&lt;/b&gt;\n</code></pre>\n`);
  expect(blockSpan(source, 0)).toBeUndefined();
});

test("markdown that marked throws any error on shows its source, as Firefox's stack overflow is no RangeError", () => {
  const lex = spyOn(Lexer.prototype, "lex").mockImplementation(() => {
    throw new Error("too much recursion");
  });
  try {
    expect(renderMarkdown("> <b>x</b>")).toBe("<pre><code>&gt; &lt;b&gt;x&lt;/b&gt;\n</code></pre>\n");
    expect(blockSpan("> <b>x</b>", 0)).toBeUndefined();
  } finally {
    lex.mockRestore();
  }
});

test("an image beside the notebook shows its alt text, and one on the web or in the text loads", () => {
  for (const href of ["figures/petal.svg", "./petal.png", "/petal.png", "//example.com/a.png", "file:///tmp/a.png"]) {
    expect(renderMarkdown(`![Petal *sizes*](${href})`)).toBe("<p>Petal <em>sizes</em></p>\n");
  }
  for (const href of ["https://example.com/a.png", "HTTP://example.com/a.png", "data:image/png;base64,iVBORw0KGgo="]) {
    expect(renderMarkdown(`![a](${href})`)).toBe(`<p><img src="${href}" alt="a"></p>\n`);
  }
});

test("text can't break out of an attribute", () => {
  expect(renderMarkdown(`[a](https://example.com/" "x\\"><i>")`)).not.toContain("<i>");
  const image = renderMarkdown(`![a" onerror="alert(1)](https://example.com/"onerror="x "b\\" onload=\\"x")`);
  expect(image).not.toMatch(/"\s*on(error|load)=/);
});
