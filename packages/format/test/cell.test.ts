import { expect, test } from "bun:test";
import {
  KNOWN_KEYS,
  getAttr,
  hasAttr,
  isKnownKey,
  type Cell,
  type MarkerAttr,
} from "../src/index.ts";

// The cell that `# %% pin='figures/petal.svg' hide owner=ana` should parse to.
const attrs: MarkerAttr[] = [
  { key: "pin", value: "figures/petal.svg", raw: "pin='figures/petal.svg'" },
  { key: "hide", value: null, raw: "hide" },
  { key: "owner", value: "ana", raw: "owner=ana" },
];
const pinned: Cell = { kind: "code", source: "df.plot()\n", attrs, hasMarker: true };
const leading: Cell = { kind: "code", source: "import os\n", attrs: [], hasMarker: false };

test("known keys are the spec's five", () => {
  expect([...KNOWN_KEYS]).toEqual(["pin", "pin-size", "name", "hide", "skip"]);
  expect(isKnownKey("pin")).toBe(true);
  expect(isKnownKey("owner")).toBe(false);
});

test("attributes keep file order, unknown keys and original spelling", () => {
  expect(pinned.attrs.map((a) => a.key)).toEqual(["pin", "hide", "owner"]);
  expect(getAttr(pinned, "pin")?.raw).toBe("pin='figures/petal.svg'");
  expect(getAttr(pinned, "pin")?.value).toBe("figures/petal.svg");
  expect(getAttr(pinned, "owner")?.value).toBe("ana");
});

test("bare flags have a null value and count as present", () => {
  expect(getAttr(pinned, "hide")?.value).toBeNull();
  expect(hasAttr(pinned, "hide")).toBe(true);
  expect(hasAttr(pinned, "skip")).toBe(false);
});

test("getAttr returns the first of repeated keys", () => {
  const twice: Cell = {
    kind: "md",
    source: "# Title\n",
    attrs: [
      { key: "name", value: "a", raw: "name=a" },
      { key: "name", value: "b", raw: "name=b" },
    ],
    hasMarker: true,
  };
  expect(getAttr(twice, "name")?.value).toBe("a");
});

test("a leading cell has no marker and no attributes", () => {
  expect(leading.hasMarker).toBe(false);
  expect(getAttr(leading, "pin")).toBeUndefined();
});
