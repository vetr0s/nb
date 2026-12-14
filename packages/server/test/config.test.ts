import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSetting, readDependencies, readIdleTimeout, readKeepVersions, readSettings, withSetting } from "../src/config.ts";

let project: string;
beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "nb-config-"));
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

const pyproject = (text: string): void => writeFileSync(join(project, "pyproject.toml"), text);

test("the idle timeout comes from [tool.nb]", async () => {
  pyproject('[project]\nname = "demo"\n\n[tool.nb]\nidle-timeout-minutes = 30\n');
  expect(await readIdleTimeout(project)).toBe(30);
  pyproject("[tool.nb]\nidle-timeout-minutes = 0.5\n");
  expect(await readIdleTimeout(project)).toBe(0.5);
});

test("there is no idle timeout without the setting, its table or the file", async () => {
  expect(await readIdleTimeout(project)).toBeUndefined();
  for (const text of ["", "[tool.uv]\n", "[tool.nb]\n"]) {
    pyproject(text);
    expect(await readIdleTimeout(project)).toBeUndefined();
  }
});

test("a value that isn't a usable number of minutes is refused with what to do", async () => {
  // 35792 minutes overflow a timer, which would then fire at once.
  for (const value of ["0", "-5", "nan", "inf", "35792", '"30"', "true", "[30]"]) {
    pyproject(`[tool.nb]\nidle-timeout-minutes = ${value}\n`);
    await expect(readIdleTimeout(project)).rejects.toThrow(/idle-timeout-minutes in .*pyproject\.toml must be a number .*Fix it, or remove it/);
  }
  pyproject("[tool.nb]\nidle-timeout-minutes = 35791\n");
  expect(await readIdleTimeout(project)).toBe(35791);
});

test("the number of versions to keep is 20, or comes from [tool.nb], and must be a whole number above 0", async () => {
  expect(await readKeepVersions(project)).toBe(20);
  pyproject("[tool.nb]\nkeep-versions = 3\n");
  expect(await readKeepVersions(project)).toBe(3);
  for (const value of ["0", "-5", "1.5", "nan", "inf", '"30"', "true"]) {
    pyproject(`[tool.nb]\nkeep-versions = ${value}\n`);
    await expect(readKeepVersions(project)).rejects.toThrow(/keep-versions in .*pyproject\.toml must be a whole number .*Fix it, or remove it/);
  }
});

test("the dependencies come from [project], and must be a list of strings", async () => {
  expect(await readDependencies(project)).toEqual([]);
  pyproject('[project]\nname = "demo"\n');
  expect(await readDependencies(project)).toEqual([]);
  pyproject('[project]\ndependencies = [\n  "pandas>=2", # a comment\n  "matplotlib",\n]\n');
  expect(await readDependencies(project)).toEqual(["pandas>=2", "matplotlib"]);
  for (const value of ['"pandas"', "[1]", "{ pandas = 2 }"]) {
    pyproject(`[project]\ndependencies = ${value}\n`);
    await expect(readDependencies(project)).rejects.toThrow(/dependencies in .*pyproject\.toml must be a list of strings\. Fix it/);
  }
});

test("a pyproject.toml that isn't valid TOML is refused with what to do", async () => {
  pyproject("[tool.nb\n");
  await expect(readIdleTimeout(project)).rejects.toThrow(/pyproject\.toml could not be read \(.*\)\. Fix it, then open the notebook again/);
});

const SETTINGS = '[project]\nname = "p"\n\n[tool.nb]\n  keep-versions   =  3  # mine\nidle-timeout-minutes = 30\n';

test("withSetting changes the key's line in place, keeping its indent and comment", () => {
  expect(withSetting(SETTINGS, "keep-versions", 8)).toBe(SETTINGS.replace("=  3  #", "=  8  #"));
  expect(withSetting("[tool.nb]\nkeep-versions=3#x\n", "keep-versions", 4)).toBe("[tool.nb]\nkeep-versions=4#x\n");
});

test("withSetting adds a missing key after the table's last line, and a missing table at the end", () => {
  expect(withSetting("[tool.nb]\nidle-timeout-minutes = 30\n\n[tool.uv]\nx = 1\n", "keep-versions", 5)).toBe(
    "[tool.nb]\nidle-timeout-minutes = 30\nkeep-versions = 5\n\n[tool.uv]\nx = 1\n",
  );
  expect(withSetting("[tool.nb]\n[tool.uv]\n", "keep-versions", 5)).toBe("[tool.nb]\nkeep-versions = 5\n[tool.uv]\n");
  for (const text of ['[project]\nname = "p"', '[project]\nname = "p"\n\n\n']) {
    expect(withSetting(text, "keep-versions", 5)).toBe('[project]\nname = "p"\n\n[tool.nb]\nkeep-versions = 5\n');
  }
  expect(withSetting("", "keep-versions", 5)).toBe("[tool.nb]\nkeep-versions = 5\n");
});

test("withSetting removes the key's line, and leaves a file without it as it was", () => {
  const removed = withSetting(SETTINGS, "idle-timeout-minutes", null);
  expect(removed).toBe(SETTINGS.replace("idle-timeout-minutes = 30\n", ""));
  expect(withSetting(removed, "idle-timeout-minutes", null)).toBe(removed);
  expect(withSetting("", "idle-timeout-minutes", null)).toBe("");
});

test("withSetting keeps CRLF line ends and tells [tool.nb] from [tool.nb.x]", () => {
  expect(withSetting("[tool.nb]\r\nkeep-versions = 3\r\n", "keep-versions", 4)).toBe("[tool.nb]\r\nkeep-versions = 4\r\n");
  expect(withSetting('[project]\r\nname = "p"\r\n', "keep-versions", 4)).toBe('[project]\r\nname = "p"\r\n\r\n[tool.nb]\r\nkeep-versions = 4\r\n');
  expect(withSetting("[tool.nb.x]\nkeep-versions = 3\n", "keep-versions", 4)).toBe("[tool.nb.x]\nkeep-versions = 3\n\n[tool.nb]\nkeep-versions = 4\n");
  expect(withSetting("[ tool . nb ]  # nb\n", "keep-versions", 4)).toBe("[ tool . nb ]  # nb\nkeep-versions = 4\n");
});

const BAD_VERSIONS = "keep-versions must be a whole number above 0, such as 20. Type one, or clear the field to keep the last 20.";
const BAD_MINUTES = "idle-timeout-minutes must be a number above 0 and at most 35791, such as 30. Type one, or clear the field to keep idle kernels running.";

test("parseSetting takes digits and one fraction, and refuses what the reader would", () => {
  expect(parseSetting("keep-versions", "5")).toBe(5);
  expect(parseSetting("keep-versions", " 05 ")).toBe(5);
  expect(parseSetting("keep-versions", "")).toBeNull();
  expect(parseSetting("keep-versions", "  ")).toBeNull();
  expect(parseSetting("keep-versions", "9007199254740991")).toBe(9007199254740991);
  for (const text of ["0", "1.5", "-1", "1e3", "0x10", "1_000", "abc", "9007199254740992"]) {
    expect(() => parseSetting("keep-versions", text)).toThrow(new Error(BAD_VERSIONS));
  }
  expect(parseSetting("idle-timeout-minutes", "0.50")).toBe(0.5);
  expect(parseSetting("idle-timeout-minutes", "35791")).toBe(35791);
  for (const text of ["0", "35792", ".5"]) expect(() => parseSetting("idle-timeout-minutes", text)).toThrow(new Error(BAD_MINUTES));
});

test("readSettings gives each key's value, null where [tool.nb] lacks it", async () => {
  const none = { "keep-versions": null, "idle-timeout-minutes": null };
  expect(await readSettings(project)).toEqual(none);
  for (const text of ["[tool.uv]\n", "[tool.nb]\n"]) {
    pyproject(text);
    expect(await readSettings(project)).toEqual(none);
  }
  pyproject("[tool.nb]\nkeep-versions = 3\nidle-timeout-minutes = 0.5\n");
  expect(await readSettings(project)).toEqual({ "keep-versions": 3, "idle-timeout-minutes": 0.5 });
  pyproject("[tool.nb]\nkeep-versions = 0\n");
  await expect(readSettings(project)).rejects.toThrow(
    `keep-versions in ${join(project, "pyproject.toml")} must be a whole number above 0. Fix it, or remove it to keep the last 20, then try again.`,
  );
});
