import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportPy, parse } from "../src/index.ts";

const notebook = [
  "import os",
  "",
  "# %% [md]",
  "# # Title",
  "#",
  "# Some text.",
  "",
  '# %% name=load pin="a.svg"',
  "x = 1",
  "",
  "# %% skip",
  "slow()",
  "",
  "# %%",
  "",
  "# %% hide",
  "print(x)",
].join("\n");

describe("exportPy", () => {
  test("drops markers, markdown, skip cells and empty cells", () => {
    expect(exportPy(parse(notebook))).toBe("import os\n\nx = 1\n\nprint(x)\n");
  });

  test("keeps markdown as comments when asked", () => {
    expect(exportPy(parse(notebook), { keepMarkdown: true })).toBe(
      "import os\n\n# # Title\n#\n# Some text.\n\nx = 1\n\nprint(x)\n",
    );
  });

  test("skip drops markdown cells too", () => {
    expect(exportPy(parse("# %% [md] skip\n# a\n\n# %%\nx\n"), { keepMarkdown: true })).toBe("x\n");
  });

  test("a cell with an invalid marker is code and is kept", () => {
    expect(exportPy(parse("# %% pin=\nx = 1\n"))).toBe("x = 1\n");
  });

  test("blank lines inside a cell are kept; a missing final newline is added", () => {
    expect(exportPy(parse("# %%\ndef f():\n\n    return 1\n\n\n# %%\nf()"))).toBe("def f():\n\n    return 1\n\n\nf()\n");
  });

  test("a notebook with nothing to run exports as an empty script", () => {
    expect(exportPy(parse(""))).toBe("");
    expect(exportPy(parse("# %% [md]\n# only prose\n"))).toBe("");
  });

  test("CRLF notebooks export with CRLF", () => {
    expect(exportPy(parse(notebook.replaceAll("\n", "\r\n")))).toBe("import os\r\n\r\nx = 1\r\n\r\nprint(x)\r\n");
  });

  test("the export reads back as one plain code cell", () => {
    const script = exportPy(parse(notebook), { keepMarkdown: true });
    const back = parse(script);
    expect(back.cells.length).toBe(1);
    expect(back.cells[0]?.hasMarker).toBe(false);
  });
});

// The acceptance check: the exported iris example runs with python. It needs
// pandas and matplotlib, so it is skipped where they aren't installed; set
// NB_TEST_PYTHON to a python that has them to run it.
const python = process.env.NB_TEST_PYTHON ?? "python3";
const hasDeps = (() => {
  try {
    return Bun.spawnSync([python, "-c", "import pandas, matplotlib"]).exitCode === 0;
  } catch {
    return false;
  }
})();

test.skipIf(!hasDeps)("the exported iris example runs with python", async () => {
  const dir = new URL("../../../examples/iris/", import.meta.url).pathname;
  const text = await Bun.file(join(dir, "iris.nb.py")).text();
  const script = join(mkdtempSync(join(tmpdir(), "nb-export-")), "iris.py");
  writeFileSync(script, exportPy(parse(text), { keepMarkdown: true }));
  const run = Bun.spawnSync([python, script], { cwd: dir, env: { ...process.env, MPLBACKEND: "Agg" } });
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
});
