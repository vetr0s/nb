// Drives the real `nb history` command, with a state folder of its own. Times print in UTC here.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dbPath, openDb } from "../../server/src/db/db.ts";

const NB = [process.execPath, resolve(import.meta.dir, "../src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");
const USAGE = 'nb: "nb history" takes one notebook. Run nb history <file> [--restore N].\n';

let root: string;
let dir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-history-")));
  dir = join(root, "project");
  mkdirSync(join(dir, ".venv", "bin"), { recursive: true });
  writeFileSync(join(dir, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(dir, "pyproject.toml"), "");
  writeFileSync(join(dir, "a.nb.py"), "# %%\nx = 1\n");
});

afterEach(async () => {
  await nb(["server", "stop"]);
  rmSync(root, { recursive: true, force: true });
});

interface Result {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

async function nb(args: string[], cwd = dir): Promise<Result> {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  const env = { ...process.env, TZ: "UTC", XDG_STATE_HOME: join(root, "state"), NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" };
  const child = Bun.spawn([...NB, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: child.exitCode, out, err };
}

/** The versions of a.nb.py in the project's database, oldest first. */
function versions(): string[] {
  const db = openDb(dbPath(dir));
  try {
    return db.query<{ content: string }, []>("SELECT content FROM file_history WHERE path = 'a.nb.py' ORDER BY id").all().map(({ content }) => content);
  } finally {
    db.close();
  }
}

const AT = Date.UTC(2026, 11, 11, 14, 2, 13);

test("it lists the saved versions, oldest first, and restores one, keeping the text that this replaces", async () => {
  const db = openDb(dbPath(dir));
  for (const [at, content] of [[AT, "# %%\nx = 2\n"], [AT + 60_000, "# %%\nx = 3\n"]] as const) {
    db.run("INSERT INTO file_history (path, saved_at, hash, content) VALUES ('a.nb.py', ?, 'h', ?)", [at, content]);
  }
  db.close();
  expect(await nb(["history", "a.nb.py"])).toEqual({ code: 0, out: "1  2026-12-11 14:02:13\n2  2026-12-11 14:03:13\n", err: "" });
  expect(await nb(["history", "a.nb.py", "--restore", "1"])).toEqual({ code: 0, out: "Restored version 1 of a.nb.py.\n", err: "" });

  const deadline = performance.now() + 4000;
  while (versions().length < 4 && performance.now() < deadline) await Bun.sleep(20);
  expect(versions()).toEqual(["# %%\nx = 2\n", "# %%\nx = 3\n", "# %%\nx = 1\n", "# %%\nx = 2\n"]);
  expect(readFileSync(join(dir, "a.nb.py"), "utf8")).toBe("# %%\nx = 2\n");
  const { code, out } = await nb(["history", join(dir, "a.nb.py")], root);
  expect(code).toBe(0);
  expect(out).toMatch(/^1  2026-12-11 14:02:13\n2  2026-12-11 14:03:13\n3  \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\n4  \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\n$/);
}, 20_000);

test("without versions it says so, and a version that the notebook doesn't have is an error", async () => {
  expect(await nb(["history", "a.nb.py"])).toEqual({ code: 0, out: "a.nb.py has no saved versions yet. nb keeps one each time it saves an edit.\n", err: "" });
  expect(await nb(["history", "a.nb.py", "--restore", "7"])).toEqual({ code: 1, out: "", err: "nb: a.nb.py has no saved version 7. Pick one that its file history lists.\n" });
  expect(readFileSync(join(dir, "a.nb.py"), "utf8")).toBe("# %%\nx = 1\n");
}, 20_000);

test("without one notebook, or with a --restore that isn't a version, it says how to use it and starts nothing", async () => {
  expect(await nb(["history"])).toEqual({ code: 1, out: "", err: USAGE });
  expect(await nb(["history", "a.nb.py", "b.nb.py"])).toEqual({ code: 1, out: "", err: USAGE });
  for (const bad of ["x", "0", "1.5", ""]) {
    expect(await nb(["history", "a.nb.py", "--restore", bad])).toEqual({
      code: 1,
      out: "",
      err: "nb: --restore takes the number of a saved version, such as 3. Run nb history <file> to list them.\n",
    });
  }
  expect(existsSync(join(root, "state"))).toBe(false);
});
