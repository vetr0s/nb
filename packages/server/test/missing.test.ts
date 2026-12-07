import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Output } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { KernelProcess } from "../src/kernel/process.ts";
import { errorOutput } from "../src/session/missing.ts";
import { Session } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const offered = (evalue: string, ename = "ModuleNotFoundError"): string | undefined => {
  const output = errorOutput({ ename, evalue, traceback: [] });
  return output.kind === "error" ? output.install?.package : undefined;
};

test.each([
  ["sklearn", "scikit-learn"],
  ["cv2", "opencv-python"],
  ["PIL", "pillow"],
  ["yaml", "pyyaml"],
  ["pandas", "pandas"],
  ["constructor", "constructor"], // not a property every object has
])("a missing %s offers %s", (module, name) => {
  expect(offered(`No module named '${module}'`)).toBe(name);
});

test("the offer's message names the module and the package, and says what to do", () => {
  expect(errorOutput({ ename: "ModuleNotFoundError", evalue: "No module named 'sklearn'", traceback: ["tb"] })).toEqual({
    kind: "error",
    ename: "ModuleNotFoundError",
    evalue: "No module named 'sklearn'",
    traceback: ["tb"],
    install: {
      package: "scikit-learn",
      message: "The module sklearn isn't in this project's environment. Install the package scikit-learn, then run the cell again.",
    },
  });
});

test.each([
  ["a submodule of an installed package", "No module named 'sklearn.nope'"],
  ["a submodule of a plain module", "No module named 'yaml.x'; 'yaml' is not a package"],
  ["a private part of Python", "No module named '_tkinter'"],
  ["a name that would read as an option", "No module named '--index-url=x'"],
  ["a name no package can have", "No module named 'données'"],
  ["other text", "sklearn is needed"],
])("%s offers nothing", (_, evalue) => {
  expect(offered(evalue)).toBeUndefined();
});

test("another error with the same text offers nothing", () => {
  expect(offered("No module named 'sklearn'", "ValueError")).toBeUndefined();
});

test("a failed import in a real kernel makes the offer, and a client that joins later gets it too", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "nb-missing-"));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  const kernel = new KernelProcess({ python: process.env.NB_TEST_PYTHON ?? "python3", cwd, env: { NB_BLOB_DIR: join(cwd, "blobs") } });
  const session = new Session({ path: "demo.nb.py", text: "# %%\nimport nb_no_such_module.sub\n", kernel, db: openDb(":memory:") });
  cleanups.push(() => session.close());
  const client = new FakeClient();
  session.join(client);
  const done = client.next((m) => m.type === "runFinished");
  session.apply(client, { type: "run", cellIds: session.cellIds() });
  await done;
  const late = new FakeClient();
  session.join(late);

  const outputs = ({ got }: FakeClient): Output[] => got.flatMap((m) => (m.type === "output" ? [m.output] : []));
  for (const each of [client, late]) {
    expect(outputs(each)).toEqual([
      expect.objectContaining({ kind: "error", install: { package: "nb_no_such_module", message: expect.any(String) } }),
    ]);
  }
});
