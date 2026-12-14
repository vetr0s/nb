// `[project] dependencies` in pyproject.toml: the versions that .venv holds, and edits that change only the one entry.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDependencies, packageName, withDependency, withoutDependency } from "../src/dependencies.ts";

const PATH = "/p/pyproject.toml";
const EXAMPLE = '[project]\nname = "iris"\nversion = "0.1.0"\nrequires-python = ">=3.11"\ndependencies = ["pandas", "matplotlib"]\n';
const LINES = `[project]
name = "p"
dependencies = [
    "pandas>=2", # plots need it
    "matplotlib",
]

[project.optional-dependencies]
dev = ["pytest"]
`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nb-dependencies-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const project = (dependencies: string): string => `[project]\nname = "p"\ndependencies = ${dependencies}\n`;

test("packageName finds and normalizes the name", () => {
  expect(packageName("Zope.Interface>=6")).toBe("zope-interface");
  expect(packageName("scikit_learn[alldeps]")).toBe("scikit-learn");
  expect(packageName("requests @ https://x/r.whl")).toBe("requests");
  for (const nameless of ["./local", " pandas", ""]) expect(packageName(nameless)).toBeNull();
});

test("listDependencies pairs each entry with its dist-info version", async () => {
  const requirements = ["pandas>=2", "pyyaml", "scikit-learn[alldeps]", "Zope-Interface", "seaborn ; python_version >= '3.9'"];
  writeFileSync(join(dir, "pyproject.toml"), project(JSON.stringify(requirements)));
  const expected = (versions: (string | null)[]) => requirements.map((requirement, i) => ({ requirement, version: versions[i] ?? null }));
  expect(await listDependencies(dir)).toEqual(expected([null, null, null, null, null]));

  const site = join(dir, ".venv", "lib", "python3.12", "site-packages");
  for (const folder of ["pandas-2.2.3.dist-info", "PyYAML-6.0.1.dist-info", "scikit_learn-1.5.0.dist-info", "zope.interface-6.0.dist-info"]) {
    mkdirSync(join(site, folder), { recursive: true });
  }
  writeFileSync(join(site, "six.py"), "");
  expect(await listDependencies(dir)).toEqual(expected(["2.2.3", "6.0.1", "1.5.0", "6.0", null]));

  chmodSync(site, 0);
  try {
    await expect(listDependencies(dir)).rejects.toThrow(`${site} could not be listed (`);
  } finally {
    chmodSync(site, 0o755);
  }
});

test("an add changes only the dependencies array", () => {
  const add = (text: string): string => withDependency(text, "seaborn", PATH);
  expect(add(project('["pandas", "matplotlib"]'))).toBe(project('["pandas", "matplotlib", "seaborn"]'));
  expect(add(project("[]"))).toBe(project('["seaborn"]'));
  expect(add(project("['pandas',]"))).toBe(project(`['pandas', "seaborn",]`));
  expect(add(LINES)).toBe(LINES.replace('    "matplotlib",\n', '    "matplotlib",\n    "seaborn",\n'));
  expect(add('[project]\nname = "p"\n\n[tool.nb]\nkeep-versions = 3\n')).toBe('[project]\ndependencies = ["seaborn"]\nname = "p"\n\n[tool.nb]\nkeep-versions = 3\n');
  expect(withDependency(project("[]"), 'a"b', PATH)).toBe(project('["a\\"b"]'));
});

test("a remove takes out the entry and its separator", () => {
  expect(withoutDependency(LINES, "pandas>=2", PATH)).toBe(LINES.replace('    "pandas>=2", # plots need it\n', ""));
  expect(withoutDependency(project('["pandas", "matplotlib"]'), "pandas", PATH)).toBe(project('["matplotlib"]'));
  expect(withoutDependency(project(`['pandas', "matplotlib"]`), "pandas", PATH)).toBe(project('["matplotlib"]'));
  expect(withoutDependency(project('["pandas", "matplotlib"]'), "matplotlib", PATH)).toBe(project('["pandas"]'));
  expect(withoutDependency(project('["seaborn"]'), "seaborn", PATH)).toBe(project("[]"));
});

test("an add is refused with the reason", () => {
  const add = (text: string, requirement: string) => () => withDependency(text, requirement, PATH);
  expect(add(EXAMPLE, "./local")).toThrow(
    new Error(`"./local" doesn't start with a package name. Type a name such as seaborn, or one with a version such as seaborn>=0.13.`),
  );
  for (const text of ["", "[tool.nb]\n"]) {
    expect(add(text, "seaborn")).toThrow(
      new Error(`${PATH} has no [project] table, so nb can't list seaborn there. Add a [project] table with the project's name, then add the package again.`),
    );
  }
  expect(add('[project]\ndependencies = "pandas"\n', "seaborn")).toThrow(
    new Error(`dependencies in ${PATH} must be a list of strings. Fix it, then open the notebook again.`),
  );
  expect(add(EXAMPLE, "Pandas>=2")).toThrow(new Error(`[project] dependencies in ${PATH} already has "pandas". Remove it first, then add Pandas>=2.`));
  expect(add("[project", "seaborn")).toThrow(new RegExp(`^${PATH} could not be read \\(.+\\)\\. Fix it, then open the notebook again\\.$`));
});

test("an edit that would change more, or a missing entry, is refused", () => {
  // The last two edit a fake array in a string and still parse: one changes `description`, one only an entry.
  const changesMore = [
    '[project]\n"dependencies" = ["pandas"]\n',
    '[project]\nname = "p"\ndescription = """\ndependencies = ["x"]\n"""\ndependencies = ["pandas"]\n',
    '[project]\n"dependencies" = ["""\ndependencies = ["x", "y"]\n""", "pandas"]\n',
  ];
  for (const text of changesMore) {
    expect(() => withDependency(text, "seaborn", PATH)).toThrow(
      new Error(`nb could not add seaborn to [project] dependencies in ${PATH} without changing more of the file. Add it by hand.`),
    );
    expect(() => withoutDependency(text, "pandas", PATH)).toThrow(
      new Error(`nb could not remove "pandas" from [project] dependencies in ${PATH} without changing more of the file. Remove it by hand.`),
    );
  }
  for (const missing of ["seaborn", "Pandas"]) {
    expect(() => withoutDependency(EXAMPLE, missing, PATH)).toThrow(
      new Error(`[project] dependencies in ${PATH} has no "${missing}". Show the sidebar again to see the list as it is now.`),
    );
  }
});
