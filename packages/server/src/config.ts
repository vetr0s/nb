// What nb reads from a project's pyproject.toml: its own settings in `[tool.nb]`, and the packages the
// project depends on. It also writes a `[tool.nb]` key for the Settings tab. Bun parses TOML but can't
// write it, so `withSetting` edits that key's line of the text, and `writeSetting` writes only an edit
// that parses to the old file with just that key changed.
import { join } from "node:path";
import type { ProjectSetting, ProjectSettings } from "@nb/protocol";
import { NotebookFile } from "./session/file.ts";

/** The longest a timer can wait; a longer one fires at once. */
const MAX_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);
const DEFAULT_KEEP_VERSIONS = 20;

interface Pyproject {
  readonly project?: { readonly dependencies?: unknown };
  readonly tool?: { readonly nb?: { readonly [key in ProjectSetting]?: unknown } };
}

interface Rule {
  readonly valid: (value: unknown) => boolean;
  /** What the reader says of a value in `path` that isn't valid. */
  readonly unread: (path: string) => string;
  /** What `parseSetting` says of typed text that isn't valid. */
  readonly untyped: string;
}

/** What each key may hold, so the Settings tab can't write a value its reader refuses. */
const RULES: Readonly<Record<ProjectSetting, Rule>> = {
  "keep-versions": {
    valid: (versions) => Number.isSafeInteger(versions) && (versions as number) > 0,
    unread: (path) => `keep-versions in ${path} must be a whole number above 0. Fix it, or remove it to keep the last ${DEFAULT_KEEP_VERSIONS}, then try again.`,
    untyped: `keep-versions must be a whole number above 0, such as 20. Type one, or clear the field to keep the last ${DEFAULT_KEEP_VERSIONS}.`,
  },
  "idle-timeout-minutes": {
    valid: (minutes) => typeof minutes === "number" && minutes > 0 && minutes <= MAX_MINUTES,
    unread: (path) =>
      `idle-timeout-minutes in ${path} must be a number above 0 and at most ${MAX_MINUTES}. Fix it, or remove it to keep idle kernels running, then open the notebook again.`,
    untyped: `idle-timeout-minutes must be a number above 0 and at most ${MAX_MINUTES}, such as 30. Type one, or clear the field to keep idle kernels running.`,
  },
};

/** `[tool.nb]`'s header line, and a line that starts the next table. `s`, so `.` takes a CRLF line's `\r`. */
const TABLE = /^\s*\[\s*tool\s*\.\s*nb\s*\]\s*(#.*)?$/s;
const NEXT_TABLE = /^\s*\[/;

/** `idle-timeout-minutes`: how long a kernel may be idle before it is stopped. Absent: forever. */
export async function readIdleTimeout(projectDir: string): Promise<number | undefined> {
  const path = pyprojectPath(projectDir);
  return setting(path, await readPyproject(path), "idle-timeout-minutes");
}

/** `keep-versions`: how many runs of a cell, across its edits, keep their outputs. */
export async function readKeepVersions(projectDir: string): Promise<number> {
  const path = pyprojectPath(projectDir);
  return setting(path, await readPyproject(path), "keep-versions") ?? DEFAULT_KEEP_VERSIONS;
}

/** Each `[tool.nb]` key's value, null where the table lacks it. Throws what the readers throw. */
export async function readSettings(projectDir: string): Promise<ProjectSettings> {
  const path = pyprojectPath(projectDir);
  const pyproject = await readPyproject(path);
  return {
    "keep-versions": setting(path, pyproject, "keep-versions") ?? null,
    "idle-timeout-minutes": setting(path, pyproject, "idle-timeout-minutes") ?? null,
  };
}

function setting(path: string, pyproject: Pyproject, key: ProjectSetting): number | undefined {
  const value = pyproject.tool?.nb?.[key];
  if (value === undefined || RULES[key].valid(value)) return value as number | undefined;
  throw new Error(RULES[key].unread(path));
}

export function isProjectSetting(key: string): key is ProjectSetting {
  return Object.hasOwn(RULES, key);
}

/** The value that `text`, as typed, sets `key` to: null to remove it. Takes digits and one optional fraction. */
export function parseSetting(key: ProjectSetting, text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  if (/^\d+(\.\d+)?$/.test(trimmed) && RULES[key].valid(value)) return value;
  throw new Error(RULES[key].untyped);
}

/**
 * `text` with `key` set to `value` in its `[tool.nb]` table, or removed where `value` is null. Only the key's line
 * changes: its indent, spacing and comment stay. A new line goes after the table's last line that isn't blank, and a
 * new table at the end. New lines end as the file's first line does.
 */
export function withSetting(text: string, key: ProjectSetting, value: number | null): string {
  const cr = /^[^\n]*\r\n/.test(text) ? "\r" : "";
  const added = `${key} = ${value}`;
  const lines = text.split("\n");
  const header = lines.findIndex((line) => TABLE.test(line));
  if (header === -1) {
    if (value === null) return text;
    const kept = text.trimEnd();
    return `${kept === "" ? "" : `${kept}${cr}\n${cr}\n`}[tool.nb]${cr}\n${added}${cr}\n`;
  }
  const next = lines.findIndex((line, i) => i > header && NEXT_TABLE.test(line));
  const end = next === -1 ? lines.length : next;
  const pattern = new RegExp(`^(\\s*${key}\\s*=\\s*)([^\\s#]+)(.*)$`, "s");
  const at = lines.findIndex((line, i) => i > header && i < end && pattern.test(line));
  if (at !== -1) {
    if (value === null) lines.splice(at, 1);
    else lines[at] = (lines[at] as string).replace(pattern, `$1${value}$3`);
    return lines.join("\n");
  }
  if (value === null) return text;
  let last = end - 1;
  while (last > header && (lines[last] as string).trim() === "") last--;
  if (last === lines.length - 1) {
    // The file's last line has no line end yet.
    lines[last] += cr;
    lines.push("");
  }
  lines.splice(last + 1, 0, added + cr);
  return lines.join("\n");
}

/** Each pyproject.toml's latest write. Writes to one file run in turn, as each saves over the text it read. */
const writes = new Map<string, Promise<unknown>>();

/**
 * Sets `key` in the project's pyproject.toml, or removes it where `value` is null, and gives the settings read back.
 * Writes nothing if the file already holds `value`, and refuses an edit that would change more than that key.
 */
export function writeSetting(projectDir: string, key: ProjectSetting, value: number | null): Promise<ProjectSettings> {
  // shortcut: keyed by path, so two paths to one file through a symlink still race. Key by real path if that matters.
  const path = pyprojectPath(projectDir);
  const run = (writes.get(path) ?? Promise.resolve()).then(() => editSetting(projectDir, key, value));
  const done = run.catch(() => {});
  writes.set(path, done);
  void done.then(() => {
    if (writes.get(path) === done) writes.delete(path);
  });
  return run;
}

async function editSetting(projectDir: string, key: ProjectSetting, value: number | null): Promise<ProjectSettings> {
  const path = pyprojectPath(projectDir);
  const file = new NotebookFile(path);
  const text = await file.read().catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw new Error(`${path} could not be read (${err.message}). Fix it, then try again.`);
  });
  const old = parsePyproject(path, text);
  const inPlace = `${path} sets [tool.nb] in a way nb can't change in place. Change ${key} there by hand.`;
  const edited = withSetting(text, key, value);
  if (edited === text) {
    // No line changed. A dotted, inline or quoted key that holds another value is one `withSetting` can't find.
    if ((old.tool?.nb?.[key] ?? null) === value) return readSettings(projectDir);
    throw new Error(inPlace);
  }

  const nb: Record<string, unknown> = { ...old.tool?.nb };
  if (value === null) delete nb[key];
  else nb[key] = value;
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(edited);
  } catch {
    parsed = undefined;
  }
  if (!Bun.deepEquals(parsed, { ...old, tool: { ...old.tool, nb } })) throw new Error(inPlace);
  let saved: boolean;
  try {
    saved = await file.save(edited);
  } catch (err) {
    throw new Error(`${path} could not be written (${(err as Error).message}). Check that you can write to it, then try again.`);
  }
  if (!saved) throw new Error(`${path} changed while nb was writing it, so nothing was written. Try again.`);
  return readSettings(projectDir);
}

/** `[project] dependencies`, e.g. `pandas>=2`. */
export async function readDependencies(projectDir: string): Promise<readonly string[]> {
  const path = pyprojectPath(projectDir);
  const dependencies = (await readPyproject(path)).project?.dependencies ?? [];
  if (Array.isArray(dependencies) && dependencies.every((d) => typeof d === "string")) return dependencies;
  throw new Error(`dependencies in ${path} must be a list of strings. Fix it, then open the notebook again.`);
}

function pyprojectPath(projectDir: string): string {
  return join(projectDir, "pyproject.toml");
}

async function readPyproject(path: string): Promise<Pyproject> {
  const file = Bun.file(path);
  if (!(await file.exists())) return {};
  return parsePyproject(path, await file.text());
}

function parsePyproject(path: string, text: string): Pyproject {
  try {
    return Bun.TOML.parse(text);
  } catch (err) {
    throw new Error(`${path} could not be read (${(err as Error).message}). Fix it, then open the notebook again.`);
  }
}
