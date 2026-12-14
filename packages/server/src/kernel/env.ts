// A project's Python environment, `<project>/.venv`, and the kernel that runs
// in it. uv creates the environment when it is installed, `python -m venv`
// (which brings pip) otherwise. A new environment gets the dependencies that
// pyproject.toml lists. An existing .venv is the user's: it is used as it is, never
// repaired or deleted, and only `installPackages` changes it, when a person asks for
// a package. That writes neither pyproject.toml nor uv.lock.
//
// The Python is there long before the packages are, so a .venv whose creation was
// cut short would pass for the user's. nb therefore keeps a file, UNFINISHED, in it
// from start to end. A .venv that has one and isn't being created was left by a
// server that was killed: it is emptied and created again.

import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PythonEnv } from "@nb/protocol";
import { blobDir } from "../blobs/store.ts";
import { readDependencies } from "../config.ts";
import { KernelProcess } from "./process.ts";

const UNFINISHED = "nb-unfinished.txt";
const UNFINISHED_TEXT = `nb has not finished creating this environment.
If that was cut short, nb empties this folder and starts over when it next opens a notebook or installs a package.
To keep the folder as it is, delete this file.
`;

/** Environments being created, by path; concurrent callers share one creation. */
const creating = new Map<string, Promise<string>>();

/** The last install into each environment, by its Python. They go one at a time, as pip doesn't lock the folder. */
const installs = new Map<string, Promise<void>>();

/** Start a kernel in the project's environment, creating the environment if there is none. `stop` ends the creation. */
export async function startKernel(projectDir: string, stop?: AbortSignal): Promise<KernelProcess> {
  const cwd = resolve(projectDir);
  const python = await ensureEnv(cwd, stop);
  return new KernelProcess({ python, cwd, env: { NB_BLOB_DIR: blobDir(cwd) } });
}

/** The Python of the project's `.venv`, which is created if there is none. `stop` ends the creation. */
export async function ensureEnv(projectDir: string, stop?: AbortSignal): Promise<string> {
  const venv = resolve(projectDir, ".venv");
  const pending = creating.get(venv);
  if (pending !== undefined) return pending;
  const python = join(venv, "bin", "python");
  if (existsSync(python) && !existsSync(join(venv, UNFINISHED))) return python;
  const created = createEnv(resolve(projectDir), venv, stop)
    .then(() => python)
    .finally(() => creating.delete(venv));
  creating.set(venv, created);
  return created;
}

/** What made the project's `.venv`, and its Python. Synchronous, as no await may come between a kernel's start and its session. */
export function describeEnv(projectDir: string): PythonEnv | undefined {
  let config: string;
  try {
    config = readFileSync(join(projectDir, ".venv", "pyvenv.cfg"), "utf8");
  } catch {
    return undefined; // the .venv's Python can work without it, so the notebook opens all the same
  }
  const python = /^version(?:_info)?\s*=\s*(\d+\.\d+)/m.exec(config)?.[1];
  return python === undefined ? undefined : { tool: /^uv\s*=/m.test(config) ? "uv" : "venv", python };
}

/**
 * Install packages into the project's `.venv`, which is created if there is none. Resolves to what was
 * done and what to do next. `cancel` ends only the install, as a notebook may wait for the creation too.
 * The installer runs in `from`, so relative paths in `packages` start there. `restart` says that only a
 * kernel that starts after the install finds the module that a cell needs.
 */
export async function installPackages(projectDir: string, packages: readonly string[], stop: AbortSignal, cancel = stop, from = projectDir, restart = false): Promise<string> {
  const cwd = resolve(projectDir);
  const python = await ensureEnv(cwd, stop);
  const installed = Promise.allSettled([installs.get(python)]).then(() => installInto(python, packages, resolve(from), AbortSignal.any([stop, cancel])));
  installs.set(python, installed);
  const names = packages.join(", ");
  await installed.catch((err: Error) => {
    throw new Error(`${names} could not be installed. Fix the problem below, then try again.\n${err.message}`);
  });
  const next = restart
    ? "Restart the kernel, then run the cell again, as only a kernel that starts after the install finds the module."
    : "Run the cells that need this now. A running kernel keeps the versions that it has imported until it is restarted.";
  return `Installed ${names} in ${join(cwd, ".venv")}. ${next} A new .venv gets only the dependencies in pyproject.toml, so list new packages there too.`;
}

async function installInto(python: string, packages: readonly string[], cwd: string, stop: AbortSignal): Promise<void> {
  const uv = onPath("uv");
  if (uv !== null) return run(uvInstall(uv, python, ["--", ...packages]), cwd, stop);
  // An environment that uv made has no pip.
  const hasPip = await run([python, ["-I", "-c", "import pip"]], cwd, stop).then(() => true, () => false);
  if (!hasPip) await run([python, ["-I", "-m", "ensurepip"]], cwd, stop);
  await run(pipInstall(python, packages), cwd, stop);
}

async function createEnv(cwd: string, venv: string, stop?: AbortSignal): Promise<void> {
  const dependencies = await readDependencies(cwd);
  const { create, install } = envCommands(venv, dependencies);
  const failed = `${venv} could not be created. Fix the problem below, then try again.`;
  const unfinished = join(venv, UNFINISHED);
  try {
    if (existsSync(unfinished)) await empty(venv);
    // Fails on anything already there, even a dangling link, so the rm below only deletes nb's own folder.
    else await mkdir(venv);
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (code !== "EEXIST") throw new Error(`${failed}\n${message}`);
    throw new Error(`${venv} has no working Python. Repair it, or delete it and try again to have it recreated.`);
  }
  try {
    await writeFile(unfinished, UNFINISHED_TEXT);
    // uv reads requires-python from the pyproject.toml in cwd.
    await run(create, cwd, stop);
    if (dependencies.length > 0) await run(install, cwd, stop);
    await rm(unfinished);
  } catch (err) {
    if (existsSync(venv)) await empty(venv);
    await rm(venv, { recursive: true, force: true });
    throw new Error(`${failed}\n${(err as Error).message}`);
  }
}

/** Delete all but UNFINISHED, so a deletion that is cut short still shows. */
async function empty(venv: string): Promise<void> {
  for (const name of await readdir(venv)) {
    if (name !== UNFINISHED) await rm(join(venv, name), { recursive: true, force: true });
  }
}

type Command = [command: string, args: string[]];

/** Run a command to its end. `stop` kills it and all it started, so nothing writes to the folder after this. */
async function run([command, args]: Command, cwd: string, stop?: AbortSignal): Promise<void> {
  stop?.throwIfAborted();
  // Detached: it leads its own process group, which can be killed as a whole.
  const child = Bun.spawn([command, ...args], { cwd, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  const kill = (): void => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // It ended by itself just before.
    }
  };
  stop?.addEventListener("abort", kill);
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  stop?.removeEventListener("abort", kill);
  if (code !== 0) throw new Error(`Command failed: ${command} ${args.join(" ")}\n${stderr}\n${stdout}`.trim());
}

/** How to create the environment, and how to install the dependencies into it. */
function envCommands(venv: string, dependencies: readonly string[]): { create: Command; install: Command } {
  const created = join(venv, "bin", "python");
  const uv = onPath("uv");
  if (uv !== null) {
    // --allow-existing: the folder holds UNFINISHED. -r, not the names: uv then follows `[tool.uv.sources]` too.
    return { create: [uv, ["venv", venv, "--allow-existing"]], install: uvInstall(uv, created, ["-r", "pyproject.toml"]) };
  }
  const python = onPath("python3") ?? onPath("python");
  if (python === null) {
    throw new Error("Neither uv nor Python was found. Install uv (https://docs.astral.sh/uv/) or Python 3, then try again.");
  }
  // -I, here and for pip: a venv.py or json.py in the project must not shadow the standard library.
  return { create: [python, ["-I", "-m", "venv", venv]], install: pipInstall(created, dependencies) };
}

function uvInstall(uv: string, python: string, what: readonly string[]): Command {
  return [uv, ["pip", "install", "--python", python, ...what]];
}

function pipInstall(python: string, packages: readonly string[]): Command {
  return [python, ["-I", "-m", "pip", "install", "--disable-pip-version-check", "--", ...packages]];
}

/** Where a program is on the PATH that the process has now. */
function onPath(program: string): string | null {
  return Bun.which(program, { PATH: process.env.PATH ?? "" });
}
