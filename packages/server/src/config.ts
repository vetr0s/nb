// What nb reads from a project's pyproject.toml: its own settings in `[tool.nb]`,
// and the packages the project depends on.
import { join } from "node:path";

/** The longest a timer can wait; a longer one fires at once. */
const MAX_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);
const DEFAULT_KEEP_VERSIONS = 20;

export interface Pyproject {
  readonly project?: { readonly dependencies?: unknown };
  readonly tool?: { readonly nb?: { readonly "idle-timeout-minutes"?: unknown; readonly "keep-versions"?: unknown } };
}

/** `idle-timeout-minutes`: how long a kernel may be idle before it is stopped. Absent: forever. */
export async function readIdleTimeout(projectDir: string): Promise<number | undefined> {
  const path = pyprojectPath(projectDir);
  const minutes = (await readPyproject(path)).tool?.nb?.["idle-timeout-minutes"];
  if (minutes === undefined) return undefined;
  if (typeof minutes === "number" && minutes > 0 && minutes <= MAX_MINUTES) return minutes;
  throw new Error(
    `idle-timeout-minutes in ${path} must be a number above 0 and at most ${MAX_MINUTES}. Fix it, or remove it to keep idle kernels running, then open the notebook again.`,
  );
}

/** `keep-versions`: how many runs of a cell, across its edits, keep their outputs. */
export async function readKeepVersions(projectDir: string): Promise<number> {
  const path = pyprojectPath(projectDir);
  const versions = (await readPyproject(path)).tool?.nb?.["keep-versions"] ?? DEFAULT_KEEP_VERSIONS;
  if (Number.isSafeInteger(versions) && (versions as number) > 0) return versions as number;
  throw new Error(`keep-versions in ${path} must be a whole number above 0. Fix it, or remove it to keep the last ${DEFAULT_KEEP_VERSIONS}, then try again.`);
}

/** `[project] dependencies`, e.g. `pandas>=2`. */
export async function readDependencies(projectDir: string): Promise<readonly string[]> {
  const path = pyprojectPath(projectDir);
  return dependenciesOf(await readPyproject(path), path);
}

/** The `[project] dependencies` of a parsed pyproject.toml at `path`, or none if it lists none. */
export function dependenciesOf(pyproject: Pyproject, path: string): readonly string[] {
  const dependencies = pyproject.project?.dependencies ?? [];
  if (Array.isArray(dependencies) && dependencies.every((d) => typeof d === "string")) return dependencies;
  throw new Error(`dependencies in ${path} must be a list of strings. Fix it, then open the notebook again.`);
}

export function pyprojectPath(projectDir: string): string {
  return join(projectDir, "pyproject.toml");
}

async function readPyproject(path: string): Promise<Pyproject> {
  const file = Bun.file(path);
  if (!(await file.exists())) return {};
  return parsePyproject(await file.text(), path);
}

/** The text of the pyproject.toml at `path`, parsed. */
export function parsePyproject(text: string, path: string): Pyproject {
  try {
    return Bun.TOML.parse(text);
  } catch (err) {
    throw new Error(`${path} could not be read (${(err as Error).message}). Fix it, then open the notebook again.`);
  }
}
