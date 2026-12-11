import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDependencies, readIdleTimeout, readKeepVersions } from "../src/config.ts";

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
