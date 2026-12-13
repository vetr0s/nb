// The only code that knows the .nb.py syntax: parse, serialize, and match cells
// across reparses. Pure functions with no I/O. A .nb.py file is valid Python with
// cells split by `# %%` markers; metadata lives only on the marker line, and
// serialize(parse(text)) === text for every file nb wrote. See docs/brief.md.
export type { Cell, CellKind, KnownKey, MarkerAttr, MdTag } from "./cell.ts";
export { KNOWN_KEYS, getAttr, hasAttr, isKnownKey } from "./cell.ts";
export type { MarkerError, MarkerResult, ParsedMarker, PinSize } from "./marker.ts";
export { formatAttr, isMarkerLine, makeAttr, parseMarker, parseSize, withPin } from "./marker.ts";
export type { Eol, LineSpan, ParseError, ParsedNotebook } from "./parse.ts";
export { parse } from "./parse.ts";
export type { Notebook } from "./serialize.ts";
export { markerLine, serialize } from "./serialize.ts";
export type { CellMatch, MatchCell } from "./match.ts";
export { SIMILAR, WINDOW, matchCells, similarity } from "./match.ts";
export type { ExportPyOptions } from "./export.ts";
export { exportPy } from "./export.ts";
