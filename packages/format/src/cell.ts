// The in-memory model of one notebook cell. Parse fills it from text and
// serialize writes it back, so it keeps everything needed for an exact round
// trip: marker attributes stay in file order, unknown keys are kept, and each
// attribute remembers how it was spelled (quoting, bare flag).

export type CellKind = "code" | "md";

/**
 * How a markdown cell's marker spells its type: nb's `[md]`, or Jupytext's
 * `[markdown]`, which is accepted as an alias so Jupytext files round-trip.
 */
export type MdTag = "[md]" | "[markdown]";

/** Marker keys nb understands. Any other key is preserved untouched. */
export const KNOWN_KEYS = ["pin", "pin-size", "name", "hide", "skip"] as const;
export type KnownKey = (typeof KNOWN_KEYS)[number];

/**
 * One `key=value` pair or bare flag from a `# %%` marker line.
 * `value` is the unquoted value, or null for a bare flag.
 * `raw` is the exact source text of the attribute (e.g. `pin='a b.svg'`),
 * which serialize writes back so hand-written spelling survives.
 */
export interface MarkerAttr {
  readonly key: string;
  readonly value: string | null;
  readonly raw: string;
}

/**
 * A cell. `source` is the cell body as the user edits it: for markdown cells
 * the `# ` comment prefix is already removed. `hasMarker` is false only for
 * text that appears before the first `# %%` marker (or a plain .py file),
 * which has no marker line and therefore no attributes.
 * `invalidMarker` is set only when the marker line couldn't be read: it holds
 * that line verbatim (kind is then "code" and attrs empty), so the file still
 * round-trips and the user can fix the marker.
 * `mdTag` is set only on a markdown cell read with Jupytext's `[markdown]`;
 * when it is absent, serialize writes nb's own `[md]`.
 * `title` is a Jupytext title (`# %% Load data`), the marker's text before
 * its tag and attributes, kept as written. nb gives it no meaning.
 */
export interface Cell {
  readonly kind: CellKind;
  readonly source: string;
  readonly attrs: readonly MarkerAttr[];
  readonly hasMarker: boolean;
  readonly invalidMarker?: string;
  readonly mdTag?: MdTag;
  readonly title?: string;
}

export function isKnownKey(key: string): key is KnownKey {
  return (KNOWN_KEYS as readonly string[]).includes(key);
}

/** The first attribute with this key, or undefined. */
export function getAttr(cell: Pick<Cell, "attrs">, key: string): MarkerAttr | undefined {
  return cell.attrs.find((a) => a.key === key);
}

/** True when the key is present, as a flag or with a value. */
export function hasAttr(cell: Cell, key: string): boolean {
  return getAttr(cell, key) !== undefined;
}
