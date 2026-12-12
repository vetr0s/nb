// Inline variable hints, such as `df · DataFrame 150×5` after the line of a code cell that first assigns `df`.
// Only `a = …`, `a: T = …` and `a, b = …` at the start of a line count: a hint names what the line bound.
import type { VarInfo } from "@nb/protocol";

const NAME = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const ASSIGNMENT = new RegExp(String.raw`^(${NAME}(?:\s*,\s*${NAME})*)\s*(?::[^=]*)?=(?!=)`, "u");

/** The hint after each line, by its number from 1, that is the first to assign one of `vars`. */
export function hintLines(lines: readonly string[], vars: readonly VarInfo[]): Map<number, string> {
  const left = new Map(vars.map((info) => [info.name, info]));
  const hints = new Map<number, string>();
  lines.forEach((line, i) => {
    const names = ASSIGNMENT.exec(line)?.[1]?.split(",") ?? [];
    const shown = names.flatMap((name) => {
      const info = left.get(name.trim());
      if (info === undefined) return [];
      left.delete(info.name);
      return [info.summary === "" ? `${info.name} · ${info.type}` : `${info.name} · ${info.type} ${info.summary}`];
    });
    if (shown.length > 0) hints.set(i + 1, shown.join("  "));
  });
  return hints;
}
