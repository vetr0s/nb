import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readIdleTimeout } from "../src/config.ts";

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

test("a pyproject.toml that isn't valid TOML is refused with what to do", async () => {
  pyproject("[tool.nb\n");
  await expect(readIdleTimeout(project)).rejects.toThrow(/pyproject\.toml could not be read \(.*\)\. Fix it, then open the notebook again/);
});
