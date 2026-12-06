import { describe, expect, test } from "bun:test";
import { isMarkerLine, parse, serialize, type Cell } from "../src/index.ts";

// A plain .py file (no `# %%` markers) loads as one code cell with no marker,
// and writes back unchanged (docs/brief.md, file format).
const script = [
  '"""Plot petal sizes."""',
  "import sys",
  "",
  "",
  "def main() -> None:",
  "    # %% indented, so not a marker",
  "    print(sys.argv)  # %% trailing comment",
  "",
  "#%% no space, so not a marker",
  "# %%% three percent signs",
  "",
  'if __name__ == "__main__":',
  "    main()",
  "",
].join("\n");

function plain(source: string): Cell {
  return { kind: "code", source, attrs: [], hasMarker: false };
}

describe("plain .py files", () => {
  test("load as one code cell and round-trip", () => {
    const parsed = parse(script);
    expect(parsed.cells).toEqual([plain(script)]);
    expect(parsed.errors).toEqual([]);
    expect(serialize(parsed)).toBe(script);
  });

  test("CRLF, no trailing newline and blank-only files round-trip", () => {
    for (const text of [script.replaceAll("\n", "\r\n"), "x = 1", "x = 1\n\n\n", "\n", "\n\n"]) {
      const parsed = parse(text);
      expect(parsed.cells.length).toBe(1);
      expect(parsed.cells[0]?.hasMarker).toBe(false);
      expect(serialize(parsed)).toBe(text);
    }
  });

  test("an empty file has no cells and writes back empty", () => {
    expect(parse("").cells).toEqual([]);
    expect(serialize(parse(""))).toBe("");
  });

  test("property: any text without a marker line is one cell that round-trips", () => {
    const pieces = ["x = 1", "", "    # %% y", "#%%", "# %%%", "# comment", "\t", "é😀", "a\rb", '"""doc"""'];
    let seed = 1;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 1000; n++) {
      const lines: string[] = [];
      const count = 1 + Math.floor(random() * 6);
      for (let i = 0; i < count; i++) lines.push(pieces[Math.floor(random() * pieces.length)] ?? "");
      const eol = random() < 0.3 ? "\r\n" : "\n";
      let text = lines.join(eol);
      if (random() < 0.7) text += eol;
      expect(lines.some(isMarkerLine)).toBe(false);
      if (text === "") continue;
      const parsed = parse(text);
      expect(parsed.cells.length).toBe(1);
      expect(parsed.cells[0]?.hasMarker).toBe(false);
      expect(serialize(parsed)).toBe(text);
    }
  });
});
