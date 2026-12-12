// What a markdown cell's source renders as. It goes into the app's own page, so a notebook's text must never be code there.
import { expect, test } from "bun:test";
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

test("text can't break out of an attribute", () => {
  expect(renderMarkdown(`[a](https://example.com/" "x\\"><i>")`)).not.toContain("<i>");
  const image = renderMarkdown(`![a" onerror="alert(1)](https://example.com/"onerror="x "b\\" onload=\\"x")`);
  expect(image).not.toMatch(/"\s*on(error|load)=/);
});
