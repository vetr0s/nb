// What nb reads from a project's pyproject.toml: its own settings in `[tool.nb]`,
// and the packages the project depends on.
import { join } from "node:path";

/** The longest a timer can wait; a longer one fires at once. */
const MAX_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);

interface Pyproject {
  readonly project?: { readonly dependencies?: unknown };
  readonly tool?: { readonly nb?: { readonly "idle-timeout-minutes"?: unknown } };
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
  try {
    return Bun.TOML.parse(await file.text());
  } catch (err) {
    throw new Error(`${path} could not be read (${(err as Error).message}). Fix it, then open the notebook again.`);
  }
}
