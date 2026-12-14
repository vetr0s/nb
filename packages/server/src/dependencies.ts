// `[project] dependencies` in a project's pyproject.toml, for the sidebar's Packages tab: the version of each that
// .venv holds, and adding or removing one entry. nb edits the file as text, so comments, order and every other
// key stay as written. A small scanner finds each entry's span in the array, and the nth span is the nth parsed
// value, so no TOML string is decoded here. Each edit is parsed again and refused if it changed anything else.
import { readFileSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectDependency } from "@nb/protocol";
import { dependenciesOf, parsePyproject, pyprojectPath, readDependencies, type Pyproject } from "./config.ts";

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?/;
const PROJECT_HEADER = /^[ \t]*\[[ \t]*project[ \t]*\][ \t]*(?:#.*)?$/m;
const TABLE_HEADER = /^[ \t]*\[/m;
const KEY = /^[ \t]*dependencies[ \t]*=[ \t]*\[/m;

/** Where a string starts, and where it ends, past its closing quote. */
type Span = readonly [start: number, end: number];

/** The requirement's name, normalized as PEP 503 says, or null if it doesn't start with one. */
export function packageName(requirement: string): string | null {
  const name = NAME.exec(requirement)?.[0];
  return name === undefined ? null : normalize(name);
}

function normalize(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

/** Each of `[project] dependencies`, with the version that the project's .venv holds. */
export async function listDependencies(projectDir: string): Promise<ProjectDependency[]> {
  const versions = await installedVersions(projectDir);
  return (await readDependencies(projectDir)).map((requirement) => {
    const name = packageName(requirement);
    return { requirement, version: name === null ? null : (versions.get(name) ?? null) };
  });
}

/** The version in each `<name>-<version>.dist-info` folder name in .venv's site-packages, by normalized name. */
async function installedVersions(projectDir: string): Promise<Map<string, string>> {
  const versions = new Map<string, string>();
  const lib = join(projectDir, ".venv", "lib");
  for (const python of (await namesIn(lib)).filter((name) => name.startsWith("python"))) {
    for (const folder of await namesIn(join(lib, python, "site-packages"))) {
      const [, name, version] = /^([^-]+)-(.+)\.dist-info$/.exec(folder) ?? [];
      if (name !== undefined && version !== undefined) versions.set(normalize(name), version);
    }
  }
  return versions;
}

/** The names in a folder, or none if it doesn't exist. */
async function namesIn(dir: string): Promise<string[]> {
  return readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw new Error(`${dir} could not be listed (${err.message}). Check that you can read it.`);
  });
}

/** The text of the project's pyproject.toml, or "" without one, and its path. */
export function readPyprojectText(projectDir: string): { text: string; path: string } {
  const path = pyprojectPath(projectDir);
  try {
    return { text: readFileSync(path, "utf8"), path };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { text: "", path };
    throw err;
  }
}

/** Replaces the project's pyproject.toml with what `change` makes of it. Nothing awaits between, so no change is lost. */
export function changePyproject(projectDir: string, change: (text: string, path: string) => string): void {
  const { text, path } = readPyprojectText(projectDir);
  writeFileSync(path, change(text, path));
}

/** `text` with `requirement` last in `[project] dependencies`. Throws why it can't be added. */
export function withDependency(text: string, requirement: string, path: string): string {
  const name = packageName(requirement);
  if (name === null) {
    throw new Error(`"${requirement}" doesn't start with a package name. Type a name such as seaborn, or one with a version such as seaborn>=0.13.`);
  }
  const before = parsePyproject(text, path);
  if (before.project === undefined) {
    throw new Error(`${path} has no [project] table, so nb can't list ${requirement} there. Add a [project] table with the project's name, then add the package again.`);
  }
  const dependencies = dependenciesOf(before, path);
  const same = dependencies.find((dependency) => packageName(dependency) === name);
  if (same !== undefined) throw new Error(`[project] dependencies in ${path} already has "${same}". Remove it first, then add ${requirement}.`);
  const refused = `nb could not add ${requirement} to [project] dependencies in ${path} without changing more of the file. Add it by hand.`;
  return checked(before, added(text, JSON.stringify(requirement), dependencies.length), [...dependencies, requirement], refused);
}

/** `text` without the first entry of `[project] dependencies` that is `requirement`. Throws why it can't be removed. */
export function withoutDependency(text: string, requirement: string, path: string): string {
  const before = parsePyproject(text, path);
  const dependencies = dependenciesOf(before, path);
  const index = dependencies.indexOf(requirement);
  if (index === -1) throw new Error(`[project] dependencies in ${path} has no "${requirement}". Show the sidebar again to see the list as it is now.`);
  const refused = `nb could not remove "${requirement}" from [project] dependencies in ${path} without changing more of the file. Remove it by hand.`;
  const expected = dependencies.filter((_, i) => i !== index);
  return checked(before, removed(text, index, dependencies.length), expected, refused);
}

/** `edited`, if it parses to `before` with `expected` as its dependencies. Else throws `refused`. */
function checked(before: Pyproject, edited: string | null, expected: readonly string[], refused: string): string {
  const after = edited === null ? null : parseOrNull(edited);
  const rest = (pyproject: Pyproject): Pyproject => ({ ...pyproject, project: { ...pyproject.project, dependencies: null } });
  if (after === null || !Bun.deepEquals(after.project?.dependencies, expected) || !Bun.deepEquals(rest(after), rest(before))) {
    throw new Error(refused);
  }
  return edited!;
}

function parseOrNull(text: string): Pyproject | null {
  try {
    return Bun.TOML.parse(text) as Pyproject;
  } catch {
    return null;
  }
}

function added(text: string, entry: string, count: number): string | null {
  const found = locate(text, count);
  if (found === null) return null;
  const { header, open, spans } = found;
  if (open === null) {
    const end = lineEnd(text, header);
    const line = `dependencies = [${entry}]\n`;
    return end === text.length ? `${text}\n${line}` : splice(text, end + 1, end + 1, line);
  }
  const last = spans.at(-1);
  if (last === undefined) return splice(text, open, open, entry);
  const [start, end] = last;
  const indent = text.slice(lineStart(text, start), start);
  if (/^[ \t]*$/.test(indent) && /^[ \t]*,[ \t]*(?:#.*)?\r?$/.test(text.slice(end, lineEnd(text, end)))) {
    const next = lineEnd(text, end) + 1;
    return splice(text, next, next, `${indent}${entry},\n`);
  }
  return splice(text, end, end, `, ${entry}`);
}

function removed(text: string, index: number, count: number): string | null {
  const found = locate(text, count);
  const span = found?.spans[index];
  if (found === null || span === undefined) return null;
  const [start, end] = span;
  const first = lineStart(text, start);
  const last = lineEnd(text, end);
  if (/^[ \t]*$/.test(text.slice(first, start)) && /^[ \t]*,?[ \t]*(?:#.*)?\r?$/.test(text.slice(end, last))) return splice(text, first, last + 1, "");
  const comma = /^[ \t]*,[ \t]*/.exec(text.slice(end))?.[0];
  if (comma !== undefined) return splice(text, start, end + comma.length, "");
  return splice(text, found.spans[index - 1]?.[1] ?? found.open!, end, "");
}

/**
 * The end of the `[project]` header line, the index just past the `[` of its dependencies array, or null if the
 * table has no such key, and the span of each entry. Null without the header, or if an array's spans aren't `count`.
 */
function locate(text: string, count: number): { header: number; open: number | null; spans: readonly Span[] } | null {
  const found = PROJECT_HEADER.exec(text);
  if (found === null) return null;
  const header = found.index + found[0].length;
  const table = text.slice(header);
  const key = KEY.exec(table.slice(0, TABLE_HEADER.exec(table)?.index));
  if (key === null) return { header, open: null, spans: [] };
  const open = header + key.index + key[0].length;
  const spans = entrySpans(text, open);
  return spans?.length === count ? { header, open, spans } : null;
}

/** The span of each string in the array that starts at `from`, past its `[`. Null at anything else. */
function entrySpans(text: string, from: number): Span[] | null {
  const spans: Span[] = [];
  for (let i = from; i < text.length; ) {
    const c = text[i]!;
    if (c === "]") return spans;
    if (" \t\r\n,".includes(c)) i++;
    else if (c === "#") i = lineEnd(text, i);
    else if (c === '"' || c === "'") {
      const end = stringEnd(text, i);
      if (end === null) return null;
      spans.push([i, end]);
      i = end;
    } else return null;
  }
  return null;
}

/** The end of the TOML string that starts at `start`, past its closing quotes, or null if it never closes. */
function stringEnd(text: string, start: number): number | null {
  const quote = text[start]!;
  const delimiter = text.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
  for (let i = start + delimiter.length; i < text.length; i++) {
    if (quote === '"' && text[i] === "\\") i++;
    else if (text.startsWith(delimiter, i)) {
      let end = i + delimiter.length;
      // A multi-line string may end in up to two quotes of its own.
      while (delimiter.length === 3 && text[end] === quote && end < i + 5) end++;
      return end;
    }
  }
  return null;
}

function lineStart(text: string, i: number): number {
  return text.lastIndexOf("\n", i - 1) + 1;
}

function lineEnd(text: string, i: number): number {
  const end = text.indexOf("\n", i);
  return end === -1 ? text.length : end;
}

function splice(text: string, start: number, end: number, insert: string): string {
  return text.slice(0, start) + insert + text.slice(end);
}
