// A project's Python environment, `<project>/.venv`, and the kernel that runs
// in it. uv creates the environment when it is installed, `python -m venv`
// (which brings pip) otherwise. A new environment gets the dependencies that
// pyproject.toml lists. An existing .venv is the user's: it is used as it is, and
// never repaired, deleted or installed into.

import { execFile, type ExecFileException } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { blobDir } from "../blobs/store.ts";
import { readDependencies } from "../config.ts";
import { KernelProcess } from "./process.ts";

/** Environments being created, by path; concurrent callers share one creation. */
const creating = new Map<string, Promise<string>>();

/** Start a kernel in the project's environment, creating the environment if there is none. */
export async function startKernel(projectDir: string): Promise<KernelProcess> {
  const cwd = resolve(projectDir);
  const python = await ensureEnv(cwd);
  return new KernelProcess({ python, cwd, env: { NB_BLOB_DIR: blobDir(cwd) } });
}

/** The Python of the project's `.venv`, which is created if there is none. */
export async function ensureEnv(projectDir: string): Promise<string> {
  const venv = resolve(projectDir, ".venv");
  const pending = creating.get(venv);
  if (pending !== undefined) return pending;
  const python = join(venv, "bin", "python");
  if (existsSync(python)) return python;
  const created = createEnv(resolve(projectDir), venv)
    .then(() => python)
    .finally(() => creating.delete(venv));
  creating.set(venv, created);
  return created;
}

async function createEnv(cwd: string, venv: string): Promise<void> {
  const dependencies = await readDependencies(cwd);
  const { create, install } = envCommands(venv, dependencies);
  const failed = `${venv} could not be created. Fix the problem below, then try again.`;
  try {
    // Fails on anything already there, even a dangling link, so the rm below only deletes nb's own folder.
    await mkdir(venv);
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (code !== "EEXIST") throw new Error(`${failed}\n${message}`);
    throw new Error(`${venv} has no working Python. Repair it, or delete it and try again to have it recreated.`);
  }
  try {
    // uv reads requires-python from the pyproject.toml in cwd.
    await promisify(execFile)(...create, { cwd });
    if (dependencies.length > 0) await promisify(execFile)(...install, { cwd });
  } catch (err) {
    // A half-made .venv can have a Python but no packages, and would pass for a good one.
    await rm(venv, { recursive: true, force: true });
    const { message, stdout = "" } = err as ExecFileException;
    throw new Error(`${failed}\n${message}\n${stdout}`.trim());
  }
}

type Command = [command: string, args: string[]];

/** How to create the environment, and how to install the dependencies into it. */
function envCommands(venv: string, dependencies: readonly string[]): { create: Command; install: Command } {
  const PATH = process.env.PATH ?? "";
  const created = join(venv, "bin", "python");
  const uv = Bun.which("uv", { PATH });
  if (uv !== null) {
    // -r, not the names: uv then follows `[tool.uv.sources]` too.
    return { create: [uv, ["venv", venv]], install: [uv, ["pip", "install", "--python", created, "-r", "pyproject.toml"]] };
  }
  const python = Bun.which("python3", { PATH }) ?? Bun.which("python", { PATH });
  if (python === null) {
    throw new Error("Neither uv nor Python was found. Install uv (https://docs.astral.sh/uv/) or Python 3, then try again.");
  }
  // -I: a venv.py or json.py in the project must not shadow the standard library.
  return {
    create: [python, ["-I", "-m", "venv", venv]],
    install: [created, ["-I", "-m", "pip", "install", "--disable-pip-version-check", "--", ...dependencies]],
  };
}
