import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Output } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { KernelProcess } from "../src/kernel/process.ts";
import { withModuleAdvice } from "../src/session/missing.ts";
import { Session } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const realSafePath = process.env.PYTHONSAFEPATH;
const cleanups: (() => Promise<void> | void)[] = [];
let project: string;

beforeEach(() => {
  delete process.env.PYTHONSAFEPATH;
  project = mkdtempSync(join(tmpdir(), "nb-missing-"));
  mkdirSync(join(project, "notes"));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  if (realSafePath === undefined) delete process.env.PYTHONSAFEPATH;
  else process.env.PYTHONSAFEPATH = realSafePath;
  rmSync(project, { recursive: true, force: true });
});

type ErrorOutput = Extract<Output, { kind: "error" }>;

function advised(evalue: string, { ename = "ModuleNotFoundError", path = "notes/demo.nb.py" } = {}): ErrorOutput {
  const error: ErrorOutput = { kind: "error", ename, evalue, traceback: ["tb"] };
  const { install, hint, ...same } = withModuleAdvice(error, project, path) as ErrorOutput;
  expect(same).toEqual(error);
  return { ...same, ...(install && { install }), ...(hint && { hint }) };
}

const offered = (evalue: string, ename?: string): string | undefined => advised(evalue, { ename }).install?.package;

test.each([
  ["sklearn", "scikit-learn"],
  ["cv2", "opencv-python"],
  ["PIL", "pillow"],
  ["yaml", "pyyaml"],
  ["distutils", "setuptools"],
  ["pandas", "pandas"],
  ["x", "x"],
  ["constructor", "constructor"], // not a property every object has
])("a missing %s offers %s", (module, name) => {
  expect(offered(`No module named '${module}'`)).toBe(name);
});

test("the offer's message names the module and the package, and says what to do", () => {
  expect(advised("No module named 'sklearn'")).toEqual({
    kind: "error",
    ename: "ModuleNotFoundError",
    evalue: "No module named 'sklearn'",
    traceback: ["tb"],
    install: {
      package: "scikit-learn",
      message: `The module sklearn isn't in this project's environment. Install the package scikit-learn with "nb add scikit-learn", then run the cell again.`,
    },
  });
});

test("setuptools only provides distutils to a Python that starts after the install, so its offer says to restart", () => {
  expect(advised("No module named 'distutils'").install?.message).toContain(`Install the package setuptools with "nb add setuptools", then restart the kernel and run the cell again.`);
  expect(advised("No module named 'distutils'").install?.restart).toBe(true);
  expect(advised("No module named 'setuptools'").install).toEqual({ package: "setuptools", message: expect.not.stringContaining("restart") });
});

test("a package name that nb doesn't know is worded as a guess", () => {
  const { install } = advised("No module named 'pandsa'");
  expect(install?.message).toMatch(/Check its spelling and your local files first\..* guess .*Install the package pandsa with "nb add pandsa" if you know/);
});

test.each([
  ["a submodule of an installed package", "No module named 'sklearn.nope'"],
  ["a submodule of a plain module", "No module named 'yaml.x'; 'yaml' is not a package"],
  ["a private part of Python", "No module named '_tkinter'"],
  ["a part of Python that this one lacks", "No module named 'tkinter'"],
  ["a part of another system's Python", "No module named 'winreg'"],
  ["a part of an older Python", "No module named 'imp'"],
  ["a part of a newer Python", "No module named 'annotationlib'"],
  ["a name that would read as an option", "No module named '--index-url=x'"],
  ["a name no package can have", "No module named 'données'"],
  ["a name that ends as no package can", "No module named 'foo_'"],
  ["other text", "sklearn is needed"],
])("%s offers nothing", (_, evalue) => {
  expect(advised(evalue)).toEqual({ kind: "error", ename: "ModuleNotFoundError", evalue, traceback: ["tb"] });
});

test("another error with the same text offers nothing", () => {
  expect(offered("No module named 'sklearn'", "ValueError")).toBeUndefined();
});

test.each(["near", "yaml", "parser", "near_"])("the file %s.py next to a notebook in a subfolder is explained, and no package is offered", (module) => {
  writeFileSync(join(project, "notes", `${module}.py`), "");
  const { install, hint } = advised(`No module named '${module}'`);
  expect(install).toBeUndefined();
  expect(hint).toMatch(new RegExp(`^Cells import from the project folder, so they don't find notes/${module}\\.py\\. Move it`));
});

test("a folder next to the notebook counts too, a file that isn't Python doesn't", () => {
  mkdirSync(join(project, "notes", "near"));
  writeFileSync(join(project, "notes", "far"), "");
  expect(advised("No module named 'near'")).toMatchObject({ hint: expect.stringContaining("notes/near.") });
  expect(offered("No module named 'far'")).toBe("far");
});

test("a file whose name differs in capitals is another module, on every system", () => {
  writeFileSync(join(project, "notes", "near.py"), "");
  expect(offered("No module named 'Near'")).toBe("Near");
});

test("a file in the project folder is explained by PYTHONSAFEPATH if the server has that", () => {
  writeFileSync(join(project, "helper.py"), "");
  for (const path of ["demo.nb.py", "notes/demo.nb.py"]) {
    delete process.env.PYTHONSAFEPATH;
    const { install, hint } = advised("No module named 'helper'", { path });
    expect(install).toBeUndefined();
    expect(hint).toMatch(/^helper\.py is in the project folder, which cells import from\. .*run the cell again/);
    process.env.PYTHONSAFEPATH = "1";
    expect(advised("No module named 'helper'", { path }).install).toBeUndefined();
    expect(advised("No module named 'helper'", { path }).hint).toMatch(/PYTHONSAFEPATH.*nb server stop/);
  }
});

test("a notebook whose folder is gone still gets its offer", () => {
  expect(advised("No module named 'sklearn'", { path: "deleted/demo.nb.py" }).install?.package).toBe("scikit-learn");
});

/** Run a notebook's only cell in a real kernel. Returns what its client got, and what one that joins later gets. */
async function failIn(source: string): Promise<Output[][]> {
  const kernel = new KernelProcess({ python: process.env.NB_TEST_PYTHON ?? "python3", cwd: project, env: { NB_BLOB_DIR: join(project, "blobs") } });
  const session = new Session({ project, path: "notes/demo.nb.py", text: `# %%\n${source}\n`, kernel, db: openDb(":memory:") });
  cleanups.push(() => session.close());
  const client = new FakeClient();
  session.join(client);
  const done = client.next((m) => m.type === "runFinished");
  session.apply(client, { type: "run", cellIds: session.cellIds() });
  await done;
  const late = new FakeClient();
  session.join(late);
  return [client, late].map(({ got }) => got.flatMap((m) => (m.type === "output" ? [m.output] : [])));
}

test("a failed import in a real kernel makes the offer, and a client that joins later gets it too", async () => {
  for (const outputs of await failIn("import nb_no_such_module.sub")) {
    expect(outputs).toEqual([expect.objectContaining({ kind: "error", install: { package: "nb_no_such_module", message: expect.any(String) } })]);
  }
});

test("a real kernel doesn't find a file next to the notebook, and both clients are told why", async () => {
  writeFileSync(join(project, "notes", "near.py"), "");
  for (const outputs of await failIn("import near")) {
    expect(outputs).toEqual([expect.objectContaining({ kind: "error", hint: expect.stringContaining("notes/near.py") })]);
  }
});
