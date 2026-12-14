// GET /api/listing: the files, dependencies and settings of a project, for the web app's sidebar.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FILE_LIMIT } from "@nb/protocol";
import { createServer } from "../src/server.ts";

let dir: string;
let server: ReturnType<typeof createServer>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "nb-listing-")));
  server = createServer({ port: 0, token: "secret" });
});

afterEach(async () => {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, text = ""): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function list(project = dir, token = "secret"): Promise<Response> {
  const query = new URLSearchParams({ project });
  return fetch(new URL(`/api/listing?${query}`, server.url), { headers: { authorization: `Bearer ${token}` } });
}

test("files are listed depth first, sorted, without dot names or __pycache__", async () => {
  for (const path of ["b.py", "a/z.txt", "a/b/c.txt", "data.txt", "data/x.csv", ".env", ".git/x", "__pycache__/m.pyc", "sub/__pycache__/n.pyc", "sub/.hidden/y"]) {
    write(path);
  }
  symlinkSync(join(dir, "b.py"), join(dir, "link.txt"));
  symlinkSync(dir, join(dir, "loop"));
  const res = await list();
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toStartWith("application/json");
  expect(await res.json()).toEqual({
    files: ["a/b/c.txt", "a/z.txt", "b.py", "data/x.csv", "data.txt", "link.txt", "loop"],
    more: false,
    dependencies: [],
    settings: { "keep-versions": null, "idle-timeout-minutes": null },
  });
});

test("settings are [tool.nb]'s, and a bad one gives its reader's reason", async () => {
  write("pyproject.toml", "[tool.nb]\nkeep-versions = 3\n");
  expect((await (await list()).json()).settings).toEqual({ "keep-versions": 3, "idle-timeout-minutes": null });
  write("pyproject.toml", "[tool.nb]\nidle-timeout-minutes = 0\n");
  const bad = await list();
  expect(bad.status).toBe(500);
  expect(await bad.text()).toBe(
    `idle-timeout-minutes in ${join(dir, "pyproject.toml")} must be a number above 0 and at most 35791. Fix it, or remove it to keep idle kernels running, then open the notebook again.`,
  );
});

test("dependencies are pyproject's, as written", async () => {
  write("pyproject.toml", '[project]\nname = "p"\ndependencies = ["pandas>=2", "matplotlib"]\n');
  const listing = await (await list()).json();
  expect(listing.dependencies).toEqual(["pandas>=2", "matplotlib"]);
  expect(listing.files).toContain("pyproject.toml");
  write("pyproject.toml", '[project]\nname = "p"\n');
  expect((await (await list()).json()).dependencies).toEqual([]);
});

test("only the first FILE_LIMIT files are listed, and more says so", async () => {
  for (let i = 0; i < FILE_LIMIT; i++) write(`f${String(i).padStart(4, "0")}`);
  expect((await (await list()).json()).more).toBe(false);
  write(`f${String(FILE_LIMIT).padStart(4, "0")}`);
  const listing = await (await list()).json();
  expect(listing.files).toHaveLength(FILE_LIMIT);
  expect(listing.files.at(-1)).toBe("f0999");
  expect(listing.more).toBe(true);
});

test("a request without the token, or with a relative project, is refused", async () => {
  expect((await list(dir, "wrong")).status).toBe(401);
  const res = await list("rel");
  expect(res.status).toBe(400);
  expect(await res.text()).toBe("Add ?project= with the absolute path of the project folder.");
});

test("a folder that can't be listed, or bad dependencies, gives the reason", async () => {
  const missing = join(dir, "missing");
  const res = await list(missing);
  expect(res.status).toBe(500);
  const text = await res.text();
  expect(text).toStartWith(missing);
  expect(text).toContain("could not be listed");
  expect(text).toEndWith("Check that it exists and that you can read it.");

  write("pyproject.toml", '[project]\nname = "p"\ndependencies = "pandas"\n');
  const bad = await list();
  expect(bad.status).toBe(500);
  expect(await bad.text()).toBe(`dependencies in ${join(dir, "pyproject.toml")} must be a list of strings. Fix it, then open the notebook again.`);
});
