// The colors of DESIGN.md, as tokens.css sets them, and the 7:1 that its text keeps on each background it goes on.
import { expect, test } from "bun:test";

const THEMES = ["operandi", "vivendi"] as const;
type Colors = Readonly<Record<string, string>>;

const design = await Bun.file(new URL("../../../DESIGN.md", import.meta.url)).text();
const tokens = await Bun.file(new URL("../src/ui/tokens.css", import.meta.url)).text();

/** DESIGN.md's Theme table, as each theme's colors by token. */
function designColors(): Record<(typeof THEMES)[number], Colors> {
  const rows = [...design.matchAll(/^\| `(--[\w-]+)` \| (#[0-9a-f]{6}) \| (#[0-9a-f]{6}) \|/gm)];
  return {
    operandi: Object.fromEntries(rows.map(([, token, operandi]) => [token, operandi])),
    vivendi: Object.fromEntries(rows.map(([, token, , vivendi]) => [token, vivendi])),
  };
}

function cssColors(theme: string): Colors {
  const block = tokens.slice(tokens.indexOf(`:root[data-theme="${theme}"]`));
  return Object.fromEntries([...block.slice(0, block.indexOf("}")).matchAll(/(--[\w-]+): (#[0-9a-f]{6});/g)].map(([, token, color]) => [token, color]));
}

/** DESIGN.md's "Text on backgrounds" table, as each background and the text tokens that go on it. */
function pairs(): [string, string[]][] {
  const start = design.indexOf("\n### Text on backgrounds\n");
  expect(start).toBeGreaterThan(-1);
  const section = design.slice(start, design.indexOf("\n#", start + 1));
  return [...section.matchAll(/^\| `(--[\w-]+)` \| (.+) \|$/gm)].map(([, background, texts]) => [
    background!, [...texts!.matchAll(/`(--[\w-]+)`/g)].map(([, text]) => text!),
  ]);
}

/** WCAG 2's relative luminance of a `#rrggbb` color. */
function luminance(color: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const channel = parseInt(color.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

test("tokens.css has the colors of DESIGN.md", () => {
  const colors = designColors();
  expect(Object.keys(colors.operandi)).toContain("--bg-ok");
  for (const theme of THEMES) expect(cssColors(theme)).toEqual(colors[theme]);
});

test("every text and background pair in DESIGN.md is 7:1 or better in both themes", () => {
  const colors = designColors();
  const under: string[] = [];
  for (const theme of THEMES) {
    for (const [background, texts] of pairs()) {
      for (const text of texts) {
        const ratio = contrast(colors[theme][text]!, colors[theme][background]!);
        if (!(ratio >= 7)) under.push(`${theme}: ${text} on ${background} is ${ratio.toFixed(2)}:1`);
      }
    }
  }
  expect(under).toEqual([]);
});

test("every color but --border goes in a pair, so none skips the check", () => {
  const paired = new Set(pairs().flat(2));
  expect(Object.keys(designColors().operandi).filter((token) => token !== "--border" && !paired.has(token))).toEqual([]);
});

test("the ratio is WCAG's", () => {
  expect(contrast("#000000", "#ffffff")).toBe(21);
  expect(contrast("#595959", "#ffffff")).toBeCloseTo(7.0, 2);
});
