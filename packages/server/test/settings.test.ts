// POST /api/settings: the Settings tab's ↵, which rewrites one key's line of `[tool.nb]` in the project's pyproject.toml.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/server.ts";

const EXAMPLE = readFileSync(join(import.meta.dir, "../../../examples/iris/pyproject.toml"), "utf8");
const BAD_KEY = "Add &key= with keep-versions or idle-timeout-minutes, and &value= with its new value. An empty value removes it.";
const BAD_VERSIONS = "keep-versions must be a whole number above 0, such as 20. Type one, or clear the field to keep the last 20.";
const BAD_MINUTES = "idle-timeout-minutes must be a number above 0 and at most 35791, such as 30. Type one, or clear the field to keep idle kernels running.";

let dir: string;
let pyproject: string;
let server: ReturnType<typeof createServer>;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "nb-settings-")));
  pyproject = join(dir, "pyproject.toml");
  server = createServer({ port: 0, token: "secret" });
});

afterEach(async () => {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

/** POSTs /api/settings with `query`, for `dir` unless it names a project. */
function save(query: Record<string, string>, { token = "secret", origin }: { token?: string; origin?: string } = {}): Promise<Response> {
  const search = new URLSearchParams({ project: dir, ...query });
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (origin !== undefined) headers.origin = origin;
  return fetch(new URL(`/api/settings?${search}`, server.url), { method: "POST", headers });
}

const text = (): string => readFileSync(pyproject, "utf8");

test("a setting is written to [tool.nb], and the answer is the settings as nb reads them", async () => {
  writeFileSync(pyproject, EXAMPLE);
  const res = await save({ key: "keep-versions", value: "5" });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ "keep-versions": 5, "idle-timeout-minutes": null });
  expect(text()).toBe(`${EXAMPLE}\n[tool.nb]\nkeep-versions = 5\n`);

  expect((await save({ key: "keep-versions", value: "007" })).status).toBe(200);
  expect(text()).toBe(`${EXAMPLE}\n[tool.nb]\nkeep-versions = 7\n`);

  const both = await save({ key: "idle-timeout-minutes", value: "0.5" });
  expect(await both.json()).toEqual({ "keep-versions": 7, "idle-timeout-minutes": 0.5 });
  expect(text()).toBe(`${EXAMPLE}\n[tool.nb]\nkeep-versions = 7\nidle-timeout-minutes = 0.5\n`);

  const removed = await save({ key: "idle-timeout-minutes", value: "" });
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ "keep-versions": 7, "idle-timeout-minutes": null });
  expect(text()).toBe(`${EXAMPLE}\n[tool.nb]\nkeep-versions = 7\n`);

  const listing = await fetch(new URL(`/api/listing?${new URLSearchParams({ project: dir })}`, server.url), { headers: { authorization: "Bearer secret" } });
  expect((await listing.json()).settings).toEqual({ "keep-versions": 7, "idle-timeout-minutes": null });
});

test("without pyproject.toml, a setting makes one and a removal makes none", async () => {
  const removed = await save({ key: "keep-versions", value: "" });
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ "keep-versions": null, "idle-timeout-minutes": null });
  expect(existsSync(pyproject)).toBe(false);

  expect((await save({ key: "keep-versions", value: "3" })).status).toBe(200);
  expect(text()).toBe("[tool.nb]\nkeep-versions = 3\n");
  const then = new Date(2000, 0, 1);
  utimesSync(pyproject, then, then);
  expect((await save({ key: "keep-versions", value: "3" })).status).toBe(200);
  expect(statSync(pyproject).mtimeMs).toBe(then.getTime());
});

test("a symlinked pyproject.toml stays a link", async () => {
  writeFileSync(join(dir, "real.toml"), EXAMPLE);
  symlinkSync("real.toml", pyproject);
  expect((await save({ key: "keep-versions", value: "4" })).status).toBe(200);
  expect(lstatSync(pyproject).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(dir, "real.toml"), "utf8")).toBe(`${EXAMPLE}\n[tool.nb]\nkeep-versions = 4\n`);
});

test("a bad key or value is refused, and the file is left as it was", async () => {
  writeFileSync(pyproject, EXAMPLE);
  const refused = async (query: Record<string, string>, status: number, message: string): Promise<void> => {
    const res = await save(query);
    expect([res.status, await res.text()]).toEqual([status, message]);
    expect(text()).toBe(EXAMPLE);
  };
  await refused({ key: "toString", value: "5" }, 400, BAD_KEY);
  await refused({ key: "nope", value: "5" }, 400, BAD_KEY);
  await refused({ value: "5" }, 400, BAD_KEY);
  await refused({ key: "keep-versions" }, 400, BAD_KEY);
  for (const value of ["0", "1.5", "-1", "1e3", "abc", "9007199254740992"]) await refused({ key: "keep-versions", value }, 400, BAD_VERSIONS);
  for (const value of ["0", "35792"]) await refused({ key: "idle-timeout-minutes", value }, 400, BAD_MINUTES);
  await refused({ project: "rel", key: "keep-versions", value: "5" }, 400, "Add ?project= with the absolute path of the project folder.");
});

test("a request without the token or from another site changes nothing", async () => {
  writeFileSync(pyproject, EXAMPLE);
  expect((await save({ key: "keep-versions", value: "5" }, { token: "wrong" })).status).toBe(401);
  expect((await save({ key: "keep-versions", value: "5" }, { origin: "http://evil.example" })).status).toBe(403);
  expect(text()).toBe(EXAMPLE);
});

test("two settings saved at once are both written", async () => {
  const both = { "keep-versions": 12, "idle-timeout-minutes": 30 };
  for (let round = 0; round < 10; round++) {
    writeFileSync(pyproject, EXAMPLE);
    const answers = await Promise.all([save({ key: "keep-versions", value: "12" }), save({ key: "idle-timeout-minutes", value: "30" })]);
    expect(answers.map((res) => res.status)).toEqual([200, 200]);
    expect(await Promise.all(answers.map((res) => res.json()))).toContainEqual(both);
    expect(Bun.TOML.parse(text())).toEqual({ ...Bun.TOML.parse(EXAMPLE), tool: { nb: both } });
  }
});

test("a pyproject.toml that isn't UTF-8 is refused and left as it was", async () => {
  const bytes = Buffer.from([...Buffer.from("[tool.nb]\n# "), 0xff, 0x0a]);
  writeFileSync(pyproject, bytes);
  const res = await save({ key: "keep-versions", value: "4" });
  expect([res.status, await res.text()]).toEqual([500, `${pyproject} could not be read (the file is not UTF-8 text). Fix it, then try again.`]);
  expect(readFileSync(pyproject)).toEqual(bytes);
});

test("a file nb can't change in place is refused and left as it was", async () => {
  const files = ["[tool]\nnb.keep-versions = 3\n", "tool = { nb = { keep-versions = 3 } }\n", '[tool.nb]\n"keep-versions" = 3\n'];
  for (const before of files) {
    for (const value of ["4", ""]) {
      writeFileSync(pyproject, before);
      const res = await save({ key: "keep-versions", value });
      expect([res.status, await res.text()]).toEqual([500, `${pyproject} sets [tool.nb] in a way nb can't change in place. Change keep-versions there by hand.`]);
      expect(text()).toBe(before);
    }
  }
  writeFileSync(pyproject, "[tool.nb\n");
  const res = await save({ key: "keep-versions", value: "4" });
  expect(res.status).toBe(500);
  const message = await res.text();
  expect(message).toStartWith(`${pyproject} could not be read (TOML Parse error`);
  expect(message).toEndWith("). Fix it, then open the notebook again.");
  expect(text()).toBe("[tool.nb\n");
});
