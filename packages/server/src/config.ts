// A project's nb settings: the `[tool.nb]` table of its pyproject.toml.
import { join } from "node:path";

/** The longest a timer can wait; a longer one fires at once. */
const MAX_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);

/** `idle-timeout-minutes`: how long a kernel may be idle before it is stopped. Absent: forever. */
export async function readIdleTimeout(projectDir: string): Promise<number | undefined> {
  const path = join(projectDir, "pyproject.toml");
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  let config: { tool?: { nb?: { "idle-timeout-minutes"?: unknown } } };
  try {
    config = Bun.TOML.parse(await file.text());
  } catch (err) {
    throw new Error(`${path} could not be read (${(err as Error).message}). Fix it, then open the notebook again.`);
  }
  const minutes = config.tool?.nb?.["idle-timeout-minutes"];
  if (minutes === undefined) return undefined;
  if (typeof minutes === "number" && minutes > 0 && minutes <= MAX_MINUTES) return minutes;
  throw new Error(
    `idle-timeout-minutes in ${path} must be a number above 0 and at most ${MAX_MINUTES}. Fix it, or remove it to keep idle kernels running, then open the notebook again.`,
  );
}
