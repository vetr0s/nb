import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { KernelMessage } from "@nb/protocol";
import { hashBytes } from "../src/blobs/store.ts";
import { ensureEnv, startKernel } from "../src/kernel/env.ts";
import type { KernelProcess } from "../src/kernel/process.ts";
import { createServer } from "../src/server.ts";

const realPath = process.env.PATH;
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");

let root: string;
let bin: string;
let project: string;
let log: string;

// PATH is one folder of fake tools, so the machine's own uv is never found.
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-env-")));
  bin = join(root, "bin");
  project = join(root, "project");
  log = join(root, "log");
  mkdirSync(bin);
  mkdirSync(project);
  process.env.PATH = bin;
});

afterEach(() => {
  process.env.PATH = realPath;
  rmSync(root, { recursive: true, force: true });
});

/** A fake tool that logs its folder and arguments, then runs `script`. */
function tool(name: string, script: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} in $(pwd -P): $*" >> '${log}'\n${script}\n`, { mode: 0o755 });
}

/** Stands in for `uv venv <path>`: a real environment, without the slow pip install. */
const uvVenv = `exec '${python}' -m venv --without-pip "$2"`;
const realPython = `exec '${python}' "$@"`;

const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

/** Run code and return its messages, until its done. */
function run(kernel: KernelProcess, code: string): Promise<KernelMessage[]> {
  return new Promise((resolve) => {
    const messages: KernelMessage[] = [];
    const off = kernel.onMessage((message) => {
      messages.push(message);
      if (message.type !== "done") return;
      off();
      resolve(messages);
    });
    kernel.send({ type: "execute", exec_id: "e1", code });
  });
}

test("uv creates the environment when it is installed", async () => {
  tool("uv", uvVenv);
  tool("python3", realPython);
  expect(await ensureEnv(project)).toBe(join(project, ".venv", "bin", "python"));
  expect(existsSync(join(project, ".venv", "bin", "python"))).toBe(true);
  expect(calls()).toEqual([`uv in ${project}: venv ${join(project, ".venv")} --allow-existing`]);
});

test("without uv, python -m venv creates it, with pip, whatever the project's files are called", async () => {
  tool("python3", realPython);
  writeFileSync(join(project, "venv.py"), "raise SystemExit('the project shadowed the standard library')");
  const created = await ensureEnv(project);
  const pip = Bun.spawnSync([created, "-m", "pip", "--version"]);
  expect(pip.stdout.toString()).toContain(join(project, ".venv"));
}, 60_000);

const declare = (...dependencies: string[]): void =>
  writeFileSync(join(project, "pyproject.toml"), `[project]\nname = "demo"\nversion = "1"\ndependencies = ${JSON.stringify(dependencies)}\n`);

test("a new environment gets the dependencies in pyproject.toml, an existing one is used as it is", async () => {
  tool("uv", `[ "$1" = pip ] || ${uvVenv}`);
  declare("pandas");
  const created = await ensureEnv(project);
  const both = [`uv in ${project}: venv ${join(project, ".venv")} --allow-existing`, `uv in ${project}: pip install --python ${created} -r pyproject.toml`];
  expect(calls()).toEqual(both);
  declare("pandas", "matplotlib");
  await ensureEnv(project);
  expect(calls()).toEqual(both);
});

/** A wheel that needs no download, with one module. */
function makeWheel(): string {
  const wheel = join(root, "nbdemo-1.0-py3-none-any.whl");
  const script = `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("nbdemo.py", "answer = 42\\n")
    z.writestr("nbdemo-1.0.dist-info/METADATA", "Metadata-Version: 2.1\\nName: nbdemo\\nVersion: 1.0\\n")
    z.writestr("nbdemo-1.0.dist-info/WHEEL", "Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
    z.writestr("nbdemo-1.0.dist-info/RECORD", "")`;
  expect(Bun.spawnSync([python ?? "", "-c", script, wheel]).exitCode).toBe(0);
  return wheel;
}

test("without uv, pip installs them, and takes none of them for an option", async () => {
  tool("python3", realPython);
  declare(`nbdemo @ file://${makeWheel()}`);
  const created = await ensureEnv(project);
  expect(Bun.spawnSync([created, "-c", "import nbdemo; print(nbdemo.answer)"]).stdout.toString()).toBe("42\n");

  rmSync(join(project, ".venv"), { recursive: true });
  declare("--version");
  await expect(ensureEnv(project)).rejects.toThrow("Invalid requirement");
}, 120_000);

test("dependencies that can't be installed are reported, and the next try starts over", async () => {
  tool("uv", `[ "$1" = pip ] && echo "no such package" >&2 && exit 1\n${uvVenv}`);
  declare("pandsa");
  await expect(ensureEnv(project)).rejects.toThrow("no such package");
  expect(existsSync(join(project, ".venv"))).toBe(false);
});

/** A fake uv whose install leaves half a package, and goes on in a process of its own until the test ends. */
function slowUv(): { installing: () => Promise<number> } {
  const pid = join(root, "pid");
  const hold = `while [ -e '${log}' ]; do /bin/sleep 0.05; done`;
  tool("uv", `[ "$1" = pip ] || ${uvVenv}\necho > '${join(project, ".venv", "half")}'\n(${hold}) &\necho $! > '${pid}.new'\n/bin/mv '${pid}.new' '${pid}'\nwait`);
  return {
    installing: async () => {
      while (!existsSync(pid)) await Bun.sleep(10);
      return Number(readFileSync(pid, "utf8"));
    },
  };
}

test("a .venv left half-made by a server that was killed is emptied and created again", async () => {
  const { installing } = slowUv();
  declare("pandas");
  const source = `import { ensureEnv } from ${JSON.stringify(join(import.meta.dir, "../src/kernel/env.ts"))};\nawait ensureEnv(${JSON.stringify(project)});`;
  const server = Bun.spawn([process.execPath, "-e", source], { env: process.env });
  await installing();
  server.kill("SIGKILL");
  await server.exited;
  const venv = join(project, ".venv");
  expect(existsSync(join(venv, "bin", "python"))).toBe(true); // it passes for a good one
  expect(existsSync(join(venv, "half"))).toBe(true);

  tool("uv", `[ "$1" = pip ] || ${uvVenv}`);
  const before = calls().length;
  const created = await ensureEnv(project);
  expect(Bun.spawnSync([created, "-c", "print(1)"]).stdout.toString()).toBe("1\n");
  expect(existsSync(join(venv, "half"))).toBe(false);
  expect(calls().slice(before).map((call) => call.split(" ")[3])).toEqual(["venv", "pip"]);
  await ensureEnv(project);
  expect(calls()).toHaveLength(before + 2); // finished, so it is used as it is from now on
});

test("stopping a creation ends the installer and all it started, and leaves nothing behind", async () => {
  const { installing } = slowUv();
  declare("pandas");
  const stop = new AbortController();
  const created = ensureEnv(project, stop.signal).then(() => "created", () => "stopped");
  const pid = await installing();
  stop.abort();
  expect(await created).toBe("stopped");
  expect(existsSync(join(project, ".venv"))).toBe(false);
  const isAlive = (): boolean => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  while (isAlive()) await Bun.sleep(10); // until the system has reaped it
});

test("notebooks opened together share one creation", async () => {
  tool("uv", uvVenv);
  const created = await Promise.all([ensureEnv(project), ensureEnv(project)]);
  expect(created[0]).toBe(created[1]);
  expect(calls()).toHaveLength(1);
});

test("a failed creation says why and leaves nothing behind, so the next try starts over", async () => {
  // Debian without python3-venv: a python but no pip, and the reason is on stdout.
  tool("python3", `/bin/mkdir -p "$4/bin"; echo > "$4/bin/python"; echo "ensurepip is not available"; exit 1`);
  await expect(ensureEnv(project)).rejects.toThrow("ensurepip is not available");
  expect(existsSync(join(project, ".venv"))).toBe(false);
  tool("uv", uvVenv);
  await ensureEnv(project);
});

test("a .venv without a Python is reported, never deleted", async () => {
  tool("uv", uvVenv);
  mkdirSync(join(project, ".venv"));
  writeFileSync(join(project, ".venv", "keep"), "");
  await expect(ensureEnv(project)).rejects.toThrow(`${join(project, ".venv")} has no working Python`);
  expect(existsSync(join(project, ".venv", "keep"))).toBe(true);
  expect(calls()).toEqual([]);
});

test("a .venv link to a missing folder is reported, never deleted", async () => {
  tool("python3", realPython);
  const venv = join(project, ".venv");
  symlinkSync(join(root, "unmounted"), venv);
  await expect(ensureEnv(project)).rejects.toThrow(`${venv} has no working Python`);
  expect(readlinkSync(venv)).toBe(join(root, "unmounted"));
  expect(calls()).toEqual([]);
});

test("with neither uv nor Python, the error says what to install", async () => {
  await expect(ensureEnv(project)).rejects.toThrow("Install uv");
});

test("the kernel runs in the project's .venv, and a blob it writes is served by hash", async () => {
  tool("uv", uvVenv);
  // A relative folder: the kernel must still get an absolute NB_BLOB_DIR.
  const kernel = await startKernel(relative(process.cwd(), project));
  const server = createServer({ port: 0, token: "secret" });
  try {
    const messages = await run(
      kernel,
      `import os, sys
print(sys.prefix, os.getcwd(), os.environ["NB_BLOB_DIR"], sep="\\n")
class Png:
    def _repr_png_(self): return b"\\x89PNG fake"
Png()`,
    );
    const printed = messages.map((m) => (m.type === "stream" ? m.text : "")).join("");
    expect(printed.trim().split("\n")).toEqual([join(project, ".venv"), project, join(project, ".nb", "blobs")]);

    const png = Buffer.from("\x89PNG fake", "latin1");
    const result = messages.find((m) => m.type === "result");
    const hash = result?.type === "result" ? result.data.find((d) => d.mime === "image/png")?.blob : undefined;
    expect(hash).toBe(hashBytes(png));

    const get = (name: string, folder: string, headers: Record<string, string> = { authorization: "Bearer secret" }): Promise<Response> =>
      fetch(new URL(`/api/blobs/${name}?project=${encodeURIComponent(folder)}`, server.url), { headers });
    const res = await get(hashBytes(png), project);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(png);
    // Blobs can hold HTML: opened directly, one must not run as a page of the app.
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    expect((await get(hashBytes(png), project, {})).status).toBe(401);
    expect((await get(hashBytes(Buffer.from("other")), project)).status).toBe(404);
    expect((await get(hashBytes(png), log)).status).toBe(404); // a file, not a folder
    expect((await get("..%2Fnb.db", project)).status).toBe(404);
    expect((await get(hashBytes(png), "project")).status).toBe(400);
  } finally {
    server.stop(true);
    await kernel.shutdown();
  }
});
