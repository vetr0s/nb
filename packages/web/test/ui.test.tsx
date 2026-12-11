// What the source of the primitives in src/ui/ must keep. The `primitives` scene checks their looks and keys.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { IconButton } from "../src/ui/button.tsx";

const UI = join(import.meta.dir, "../src/ui");
const LITERALS = [/#[0-9a-fA-F]{3,8}\b/g, /\b(rgba?|hsla?)\(/g, /\bstyle=/g, /\d*\.?\d+(px|r?em)\b/g];
const LINES = ["1px", "1.5px"];

test("the primitives use only design tokens", async () => {
  const files = [...new Bun.Glob("**/*").scanSync(UI)].filter((file) => file !== "tokens.css");
  expect(files).toContain("ui.css");
  const found: string[] = [];
  for (const file of files) {
    const source = await Bun.file(join(UI, file)).text();
    for (const [match] of LITERALS.flatMap((literal) => [...source.matchAll(literal)])) {
      if (!LINES.includes(match)) found.push(`${file}: ${match}`);
    }
  }
  expect(found).toEqual([]);
});

test("IconButton needs a label", () => {
  // @ts-expect-error A screen reader can't name an icon without one.
  const unlabelled = <IconButton>‹</IconButton>;
  expect(unlabelled.type).toBe(IconButton);
});
