// The file that a cell is pinned to, as its marker says. The kernel writes it (see kernel.py).
import { extname, join, relative, resolve, sep } from "node:path";
import { getAttr, parseSize, type Cell } from "@nb/format";

export interface Pin {
  /** Starts at the project folder. */
  readonly path: string;
  /** Null: the figure's own size. */
  readonly size: string | null;
}

/** What a code cell is pinned to, or null. */
export function pinOf(cell: Pick<Cell, "kind" | "attrs">): Pin | null {
  const path = cell.kind === "code" ? (getAttr(cell, "pin")?.value ?? null) : null;
  return path === null ? null : { path, size: getAttr(cell, "pin-size")?.value ?? null };
}

/** One name for a pinned file, however its path is spelled. */
export function pinKey(project: string, path: string): string {
  return relative(project, resolve(project, path));
}

const EXTENSIONS = [".svg", ".png", ".pdf", ".csv"];

/** Why a file can't be pinned to, and what to do, or null if it can. */
export function pinProblem(project: string, path: string, size: string | null): string | null {
  if (!EXTENSIONS.includes(extname(path).toLowerCase())) return `nb can't pin to ${path}. Pin to a .svg, .png, .pdf or .csv file.`;
  if (!resolve(project, path).startsWith(join(project, sep))) return `${path} is outside the project folder. Pin to a file in it.`;
  if (size !== null && parseSize(size) === null) return `"${size}" is not a size. Write it like 800x500.`;
  return null;
}
