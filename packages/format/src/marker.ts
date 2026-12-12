// Parse one `# %%` marker line into a cell kind and its attributes.
//
// Grammar (docs/brief.md, "Marker grammar"):
//   marker  = "# %%" [ws title] [ws tag] { ws attr } [ws]
//   title   = words up to the tag or the first word with "=", with a word that isn't a known key
//   tag     = "[md]" | "[markdown]"   (Jupytext's spelling, an alias)
//   attr    = key [ "=" value ]
//   key     = letter or "_", then letters, digits, "_" or "-"
//   value   = quoted | bracketed | bare
//   quoted  = '"' ... '"' | "'" ... "'"   (backslash escapes the quote or a backslash)
//   bracketed = "[" ... "]" | "{" ... "}"   (nested, quoted parts skipped, ending the word)
//   bare    = one or more characters other than whitespace and quotes
//
// The marker must start at column 0 and `# %%` must be followed by whitespace
// or the end of the line. Anything else (`#%%`, `# %%%`, an indented `# %%`)
// is an ordinary comment, so this returns null for it.
//
// The title is Jupytext's (`# %% Load data [markdown]`), kept as written (#46).
// Keys alone are attributes, as `# %% pin` is a missing value and `# %% hide [md]`
// a misplaced tag. Inside a title they are words, so `# %% skip setup` is a title
// (#47). A title runs up to a tag, as attributes follow it. Without a tag, nb's
// flags at its end are attributes, as nb writes them after a title. A bare `pin`
// or `name` there is a title word, as it can't be an attribute. Jupytext's options
// hold JSON (`tags=["a", "b"]`), which is why a value may be bracketed.

import { isKnownKey, type CellKind, type KnownKey, type MarkerAttr, type MdTag } from "./cell.ts";

/** `mdTag` is set only when the marker used an alias, not nb's own `[md]`, and `title` only when there is one. */
export interface ParsedMarker {
  readonly ok: true;
  readonly kind: CellKind;
  readonly attrs: readonly MarkerAttr[];
  readonly mdTag?: MdTag;
  readonly title?: string;
}

/**
 * A line that is a marker but whose tail can't be read. `column` is the
 * 0-based offset in the line where the problem starts. `message` says what is
 * wrong and how to fix it, for showing to the user.
 */
export interface MarkerError {
  readonly ok: false;
  readonly column: number;
  readonly message: string;
}

export type MarkerResult = ParsedMarker | MarkerError;

const PREFIX = "# %%";
const MD_TAGS: readonly MdTag[] = ["[md]", "[markdown]"];
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*/;
const WS_RE = /[ \t\r\n\f\v]/;

/** Whether a known key takes a value (`pin`, `name`) or is a bare flag (`hide`, `skip`). */
const KNOWN_SHAPE: Record<KnownKey, "value" | "flag"> = {
  pin: "value",
  "pin-size": "value",
  name: "value",
  hide: "flag",
  skip: "flag",
};

/** True when the line opens a cell. Malformed markers still count. */
export function isMarkerLine(line: string): boolean {
  return line.startsWith(PREFIX) && (line.length === PREFIX.length || isWs(line[PREFIX.length]));
}

/**
 * Parse a single line (without its line ending). Returns null when the line is
 * not a marker, a `ParsedMarker` when it is, and a `MarkerError` when it is a
 * marker whose attributes can't be read.
 */
export function parseMarker(line: string): MarkerResult | null {
  if (!isMarkerLine(line)) return null;

  const start = skipWs(line, PREFIX.length);
  const end = titleEnd(line, start);
  const title = line.slice(start, end);
  let i = skipWs(line, end);
  let kind: CellKind = "code";
  let mdTag: MdTag | undefined;
  if (line.startsWith("[", i)) {
    const end = tokenEnd(line, i);
    const tag = MD_TAGS.find((t) => t === line.slice(i, end));
    if (tag === undefined) {
      return fail(i, `Unknown cell type "${line.slice(i, end)}" in marker. Use "[md]" for markdown, or remove it for code.`);
    }
    kind = "md";
    if (tag !== "[md]") mdTag = tag;
    i = skipWs(line, end);
  }

  const attrs: MarkerAttr[] = [];
  while (i < line.length) {
    const attr = readAttr(line, i);
    if (!attr.ok) return attr;
    attrs.push(attr.attr);
    i = skipWs(line, attr.end);
  }
  return { ok: true, kind, attrs, ...(mdTag === undefined ? {} : { mdTag }), ...(title === "" ? {} : { title }) };
}

/** Where the title that starts at `start` ends: at the tag, else before the first word with "=" and the flags at its end. */
function titleEnd(line: string, start: number): number {
  let end = start;
  let words = start;
  for (let i = start; i < line.length; ) {
    if (line[i] === "[") return end === start ? start : words;
    const next = tokenEnd(line, i);
    const word = line.slice(i, next);
    if (word.includes("=")) break;
    if (!isKnownKey(word) || (end > start && KNOWN_SHAPE[word] === "value")) end = next;
    words = next;
    i = skipWs(line, next);
  }
  return end;
}

type AttrRead = { ok: true; attr: MarkerAttr; end: number } | MarkerError;

function readAttr(line: string, start: number): AttrRead {
  const key = KEY_RE.exec(line.slice(start))?.[0];
  if (key === undefined) {
    const token = line.slice(start, tokenEnd(line, start));
    return fail(start, `"${token}" is not a valid marker attribute. Write key=value or a bare flag, with a key made of letters, digits, "_" or "-".`);
  }
  let i = start + key.length;
  let value: string | null = null;
  const shape = isKnownKey(key) ? KNOWN_SHAPE[key] : undefined;

  if (line[i] === "=") {
    i += 1;
    const quote = line[i];
    const closed = bracketEnd(line, i);
    if (quote === '"' || quote === "'") {
      const read = readQuoted(line, i, quote);
      if (read === null) {
        return fail(i, `Unclosed ${quote} in the value of "${key}". Add the closing quote.`);
      }
      value = read.value;
      i = read.end;
    } else if (closed !== null && atTokenEnd(line, closed)) {
      value = line.slice(i, closed);
      i = closed;
    } else {
      const end = tokenEnd(line, i);
      value = line.slice(i, end);
      if (value === "") {
        // Known keys get the message for their shape, so the suggested fix
        // doesn't lead straight into another error.
        if (shape === "flag") return flagError(start, key);
        if (shape === "value") return needsValueError(start, key);
        return fail(start, `"${key}=" has no value. Give it a value, quote an empty one (${key}=""), or drop the "=".`);
      }
      const q = value.search(/["']/);
      if (q !== -1) {
        return fail(i + q, `Stray quote in the value of "${key}". Quote the whole value, e.g. ${key}="...".`);
      }
      i = end;
    }
  }

  if (!atTokenEnd(line, i)) {
    return fail(i, `Unexpected "${line[i]}" after "${line.slice(start, i)}". Separate marker attributes with spaces.`);
  }

  if (shape === "value" && (value === null || value === "")) return needsValueError(start, key);
  if (shape === "flag" && value !== null) return flagError(start, key);
  return { ok: true, attr: { key, value, raw: line.slice(start, i) }, end: i };
}

/** Read a quoted value starting at the opening quote. Null if it never closes. */
function readQuoted(line: string, open: number, quote: string): { value: string; end: number } | null {
  let value = "";
  for (let i = open + 1; i < line.length; i++) {
    const c = line[i];
    if (c === quote) return { value, end: i + 1 };
    const next = line[i + 1];
    if (c === "\\" && (next === quote || next === "\\")) {
      value += next;
      i += 1;
    } else {
      value += c;
    }
  }
  return null;
}

/** The end of a `[...]` or `{...}` value that opens at `open`, skipping brackets in quotes. Null if none opens or closes there. */
function bracketEnd(line: string, open: number): number | null {
  if (line[open] !== "[" && line[open] !== "{") return null;
  let depth = 0;
  for (let i = open; i < line.length; i++) {
    const c = line[i];
    if (c === '"' || c === "'") {
      const read = readQuoted(line, i, c);
      if (read === null) return null;
      i = read.end - 1;
    } else if (c === "[" || c === "{") {
      depth++;
    } else if ((c === "]" || c === "}") && --depth === 0) {
      return i + 1;
    }
  }
  return null;
}

function isWs(c: string | undefined): boolean {
  return c !== undefined && WS_RE.test(c);
}

function skipWs(line: string, i: number): number {
  while (isWs(line[i])) i++;
  return i;
}

function atTokenEnd(line: string, i: number): boolean {
  return i >= line.length || isWs(line[i]);
}

function tokenEnd(line: string, i: number): number {
  while (i < line.length && !isWs(line[i])) i++;
  return i;
}

function needsValueError(column: number, key: string): MarkerError {
  return fail(column, `"${key}" needs a value, e.g. ${key}="...".`);
}

function flagError(column: number, key: string): MarkerError {
  return fail(column, `"${key}" is a flag and takes no value. Write just "${key}".`);
}

function fail(column: number, message: string): MarkerError {
  return { ok: false, column, message };
}

/**
 * Build an attribute from a key and value, with `raw` spelled the way nb
 * writes it, so the two can't drift apart (#6). Throws when the attribute
 * can't be written on a marker line or wouldn't read back: a key outside the
 * grammar, a value with a line break, or a known key in the wrong shape
 * (`pin`/`name` without a value, `hide`/`skip` with one).
 */
export function makeAttr(key: string, value: string | null): MarkerAttr {
  if (KEY_RE.exec(key)?.[0] !== key) {
    throw new Error(`"${key}" can't be a marker attribute key. Use letters, digits, "_" or "-", starting with a letter or "_".`);
  }
  if (value !== null && value.includes("\n")) {
    throw new Error(`The value of "${key}" has a line break, which can't go on a marker line. Remove the line break.`);
  }
  const shape = isKnownKey(key) ? KNOWN_SHAPE[key] : undefined;
  if (shape === "value" && (value === null || value === "")) {
    throw new Error(`"${key}" needs a non-empty value. Give it one, or remove the attribute.`);
  }
  if (shape === "flag" && value !== null) {
    throw new Error(`"${key}" is a flag and takes no value. Pass null as its value.`);
  }
  return { key, value, raw: value === null ? key : `${key}=${quoteValue(value)}` };
}

/**
 * The text serialize writes for an attribute. `raw` wins when it is exactly one
 * attribute token that reads back as the same key and value, so hand-written
 * spelling survives; otherwise (code changed `value` without `raw`, or `raw`
 * carries extra text) the attribute is spelled anew from `value`.
 */
export function formatAttr(attr: MarkerAttr): string {
  const read = parseMarker(`${PREFIX} ${attr.raw}`);
  const only = read !== null && read.ok && read.kind === "code" && read.attrs.length === 1 ? read.attrs[0] : undefined;
  const same = only !== undefined && only.raw === attr.raw && only.key === attr.key && only.value === attr.value;
  return same ? attr.raw : makeAttr(attr.key, attr.value).raw;
}

/** A value as nb writes it: in double quotes, with `\` and `"` escaped, the inverse of `readQuoted` (#9). */
function quoteValue(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** The size of a pinned figure, in pixels of its own dpi. */
export interface PinSize {
  readonly width: number;
  readonly height: number;
}

/** A size as a person writes it, `800x500` or `800 × 500`, or null for anything else. */
export function parseSize(text: string): PinSize | null {
  const [, width, height] = /^\s*([1-9]\d{0,4})\s*[x×]\s*([1-9]\d{0,4})\s*$/.exec(text) ?? [];
  return width === undefined || height === undefined ? null : { width: Number(width), height: Number(height) };
}

/** A cell's attributes with this pin as their first and only one, or with none if `path` is null. */
export function withPin(attrs: readonly MarkerAttr[], path: string | null, size: PinSize | null): MarkerAttr[] {
  const others = attrs.filter(({ key }) => key !== "pin" && key !== "pin-size");
  if (path === null) return others;
  const pin = [makeAttr("pin", path)];
  if (size !== null) pin.push(makeAttr("pin-size", `${size.width}x${size.height}`));
  return [...pin, ...others];
}
