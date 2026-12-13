// `nb export`. Reports are checked against the snapshots in fixtures/export, made from
// report.nb.py with the outputs below. The command itself runs against its own server.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "@nb/format";
import { PROTOCOL_VERSION, type BlobHash, type CellView, type Output } from "@nb/protocol";
import { writeServerInfo } from "@nb/server/state";
import { renderReport, type Report } from "../src/export.ts";
import { OTHER_VERSION } from "../src/run.ts";

const REPO = resolve(import.meta.dir, "../../..");
const FIXTURES = join(import.meta.dir, "fixtures", "export");
const NOTEBOOK = join(FIXTURES, "report.nb.py");
const snapshot = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");

/** The cells as a session's snapshot has them. */
function cellsOf(text: string): CellView[] {
  return parse(text).cells.map((cell, i) => ({ id: `c${i + 1}`, kind: cell.kind, source: cell.source, attrs: cell.attrs }));
}

const PNG = "a".repeat(64);
const HTML = "b".repeat(64);
const TEXT = "c".repeat(64);
const BLOBS = new Map([
  [PNG, new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
  [HTML, new TextEncoder().encode("<p>big html</p>")],
  [TEXT, new TextEncoder().encode("big text")],
]);

async function readBlob(hash: BlobHash): Promise<Uint8Array> {
  const blob = BLOBS.get(hash);
  if (blob === undefined) throw new Error(`no blob ${hash}`);
  return blob;
}

const stdout = (text: string): Output => ({ kind: "stream", name: "stdout", text });
const TABLE = "<table><tr><th>species</th><th>x</th></tr><tr><td>setosa</td><td>5.0</td></tr></table>";
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>';
const TRACEBACK = 'Traceback (most recent call last):\n  File "<cell>", line 2, in <module>\nZeroDivisionError: division by zero\n';

const OUTPUTS = new Map<string, Output[]>([
  ["c3", [stdout("a < b\n"), { kind: "stream", name: "stderr", text: "careful\n" }, stdout("done\n")]],
  ["c4", [{ kind: "result", data: [{ mime: "text/html", text: TABLE }, { mime: "text/csv", text: "species,x\nsetosa,5.0\n" }, { mime: "text/plain", text: "species    x\nsetosa   5.0" }] }]],
  ["c5", [{ kind: "display", data: [{ mime: "image/png", blob: PNG }] }]],
  ["c6", [{ kind: "result", data: [{ mime: "image/svg+xml", text: SVG }, { mime: "text/plain", text: "Logo [made] with \\ marks" }] }]],
  ["c7", [stdout("output kept in reports\n")]],
  ["c8", [{ kind: "error", ename: "ZeroDivisionError", evalue: "division by zero", traceback: [TRACEBACK] }]],
  ["c10", [{ kind: "result", data: [{ mime: "text/html", blob: HTML }, { mime: "text/plain", blob: TEXT }] }]],
]);

const REPORT: Report = { path: "report.nb.py", cells: cellsOf(readFileSync(NOTEBOOK, "utf8")), outputs: OUTPUTS };

describe("reports", () => {
  test.each(["html", "md"] as const)("--to %s matches its snapshot", async (to) => {
    expect(await renderReport(REPORT, to, false, readBlob)).toBe(snapshot(`report.${to}`));
  });

  test("a cell marked hide shows its outputs and not its source", async () => {
    const draft: Report = { path: "a.nb.py", cells: cellsOf("# %% [md] hide\n# Draft notes\n"), outputs: new Map() };
    for (const to of ["html", "md"] as const) {
      const report = await renderReport(REPORT, to, false, readBlob);
      expect(report).not.toContain("code kept out of reports");
      expect(report).toContain("output kept in reports");
      expect(await renderReport(draft, to, false, readBlob)).not.toContain("Draft notes");
    }
  });

  test("the iris example shows the figure its prose promises, without the hidden plot code", async () => {
    const iris: Report = {
      path: "iris.nb.py",
      cells: cellsOf(readFileSync(join(REPO, "examples/iris/iris.nb.py"), "utf8")),
      outputs: new Map([["c4", [{ kind: "display", data: [{ mime: "image/svg+xml", text: SVG }] }]]]),
    };
    const html = await renderReport(iris, "html", false, readBlob);
    expect(html).toContain('<img src="data:image/svg+xml;base64,');
    expect(html).not.toContain("df.plot.scatter");
    const md = await renderReport(iris, "md", false, readBlob);
    expect(md).toContain("![Figure](data:image/svg+xml;base64,");
    expect(md).not.toContain("df.plot.scatter");
  });

  test("--hide-code keeps the prose and the outputs", async () => {
    const report: Report = { path: "a.nb.py", cells: cellsOf("# %% [md]\n# # Title\n\n# %%\nprint(1)\n\n# %%\nx = 1\n"), outputs: new Map([["c2", [stdout("1\n")]]]) };
    expect(await renderReport(report, "md", true, readBlob)).toBe("# Title\n\n```\n1\n```\n");
    const html = await renderReport(report, "html", true, readBlob);
    expect(html).toContain("<main>\n<section>\n<h1>Title</h1>\n</section>\n<section>\n<pre><samp>1</samp></pre>\n</section>\n</main>");
  });

  test("an error without a traceback shows its type and message, and data with no type shown is left out", async () => {
    const report: Report = {
      path: "a.nb.py",
      cells: cellsOf("# %%\nx\n"),
      outputs: new Map([["c1", [{ kind: "error", ename: "KeyError", evalue: "'x'", traceback: [] }, { kind: "display", data: [{ mime: "text/csv", text: "a\n1\n" }] }]]]),
    };
    expect(await renderReport(report, "md", false, readBlob)).toBe("```python\nx\n```\n\n```\nKeyError: 'x'\n```\n");
  });

  test("stream text shows as a terminal leaves it: each line's last progress frame, with no colour codes", async () => {
    const red: Output = { kind: "stream", name: "stderr", text: "\u001b[31mred\u001b[0m\n" };
    const outputs = [stdout("progress\r50%\r"), stdout("100%\n"), red, stdout("a\r\nb\n")];
    const report: Report = { path: "a.nb.py", cells: cellsOf("# %%\nrun()\n"), outputs: new Map([["c1", outputs]]) };
    for (const to of ["html", "md"] as const) {
      const text = await renderReport(report, to, true, readBlob);
      for (const kept of ["100%", "red", "a", "b"]) expect(text).toContain(kept);
      for (const gone of ["50%", "\u001b", "\r"]) expect(text).not.toContain(gone);
    }
    expect(await renderReport(report, "md", true, readBlob)).toBe("```\n100%\nred\na\nb\n```\n");
    expect(await renderReport(report, "html", true, readBlob)).toContain("<pre><samp>100%\nred\na\nb</samp></pre>");
    const below: Report = { ...report, outputs: new Map([["c1", [stdout("first\nstep 1\rstep 2\r\n")]]]) };
    expect(await renderReport(below, "md", true, readBlob)).toBe("```\nfirst\nstep 2\n```\n");
  });

  test("stream text that a terminal leaves blank shows no block", async () => {
    const outputs = new Map([
      ["c1", [stdout("\r 50%\r 100%\r \r"), stdout("\u001b[0m")]],
      ["c2", [stdout("ok\n")]],
    ]);
    const report: Report = { path: "a.nb.py", cells: cellsOf("# %%\nbar()\n\n# %%\nprint('ok')\n"), outputs };
    const md = await renderReport(report, "md", true, readBlob);
    expect(md.match(/```/g)).toHaveLength(2);
    expect(md).toBe("```\nok\n```\n");
    const html = await renderReport(report, "html", true, readBlob);
    expect(html.match(/<pre>/g)).toHaveLength(1);
    expect(html).toContain("<pre><samp>ok</samp></pre>");
  });

  test("a notebook with nothing to show exports as an empty markdown file", async () => {
    expect(await renderReport({ path: "a.nb.py", cells: cellsOf("# %%\n\n# %% hide\nx\n"), outputs: new Map() }, "md", false, readBlob)).toBe("");
  });
});

// ── the command ─────────────────────────────────────────────────────────────

const NB = [process.execPath, join(REPO, "packages/cli/src/main.ts")];
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");

let root: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-export-")));
});

afterAll(async () => {
  await nb("server", "stop");
  rmSync(root, { recursive: true, force: true });
});

interface Result {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

/** Run `nb` with its state in `state`, under the test folder. */
async function nbWith(state: string, args: string[]): Promise<Result> {
  const proxy = "http://127.0.0.1:9"; // nothing may go through it
  const child = Bun.spawn([...NB, ...args], {
    cwd: root,
    env: { ...process.env, XDG_STATE_HOME: join(root, state), NB_PORT: "0", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: child.exitCode, out, err };
}

const nb = (...args: string[]): Promise<Result> => nbWith("state", args);

test("--to py prints the script with its markdown as comments, and needs no server", async () => {
  expect(await nbWith("py-state", ["export", NOTEBOOK, "--to", "py"])).toEqual({ code: 0, out: snapshot("report.py"), err: "" });
  const prose = "# # Iris quick look\n#\n# Load the *sample* data & plot it.\n\n";
  expect(await nbWith("py-state", ["export", NOTEBOOK, "--to=py", "--no-markdown"])).toEqual({ code: 0, out: snapshot("report.py").replace(prose, ""), err: "" });
  expect(existsSync(join(root, "py-state"))).toBe(false);
});

test("--to py refuses a file that isn't UTF-8, as the script would lose its characters", async () => {
  writeFileSync(join(root, "latin1.py"), Buffer.from("# %%\nname = 'Andr\xe9'\n", "latin1"));
  expect(await nbWith("py-state", ["export", "latin1.py", "--to", "py"])).toEqual({
    code: 1,
    out: "",
    err: "nb: latin1.py is not UTF-8 text, so it is not a notebook. Give the path of a .nb.py file.\n",
  });
});

test.each<[args: string[], error: string]>([
  [["export", NOTEBOOK], '"nb export" needs --to html, md or py.'],
  [["export", NOTEBOOK, "--to", "pdf"], "nb can't export to pdf. Give --to html, md or py."],
  [["export", "--to", "md"], '"nb export" takes one notebook.'],
  [["export", NOTEBOOK, "--to", "py", "--hide-code"], "--hide-code is for html and md. A script needs its code."],
  [["export", NOTEBOOK, "--to", "html", "--no-markdown"], "--no-markdown is for py. Reports keep their prose."],
  [["export", "missing.nb.py", "--to", "py"], "missing.nb.py could not be opened"],
])("nb %p says what to do", async (args, error) => {
  const { code, out, err } = await nbWith("bad-state", args);
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toContain(error);
});

test("html and md show the outputs the notebook's session has, blob-backed text included (#56)", async () => {
  const project = join(root, "project");
  mkdirSync(join(project, ".venv", "bin"), { recursive: true });
  writeFileSync(join(project, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(project, "pyproject.toml"), "");
  const path = join(project, "demo.nb.py");
  const big = "class Big:\n    def _repr_html_(self): return '<b>' + 'h' * 300_000 + '</b>'\n    def __repr__(self): return 't' * 300_000\nBig()";
  writeFileSync(path, `# %% [md]\n# # Report\n\n# %%\nprint('out')\n\n# %%\n${big}\n\n# %% hide\nprint('hidden')\n\n# %% skip\nprint('skipped')\n`);

  const before = await nb("export", path, "--to", "html");
  expect({ code: before.code, err: before.err }).toEqual({
    code: 0,
    err: `nb: 3 code cells have not run in this server, so the report shows no output for them. Run "nb run ${path}" first to include them.\n`,
  });
  expect(before.out).toContain("<h1>Report</h1>");
  expect(before.out).toContain("<pre class=\"code\"><code>print(&#x27;out&#x27;)</code></pre>\n</section>");

  expect((await nb("run", path)).code).toBe(0);
  const html = await nb("export", path, "--to", "html");
  expect({ code: html.code, err: html.err }).toEqual({ code: 0, err: "" });
  expect(html.out).toContain("<pre><samp>out</samp></pre>");
  expect(html.out.includes(`\n<b>${"h".repeat(300_000)}</b>\n`)).toBe(true); // not toContain: a failure would print it all
  expect(html.out).toContain("<section>\n<pre><samp>hidden</samp></pre>\n</section>");
  expect(html.out).not.toContain("print(&#x27;hidden&#x27;)");
  const md = await nb("export", path, "--to", "md", "--hide-code");
  expect({ code: md.code, err: md.err }).toEqual({ code: 0, err: "" });
  expect(md.out === `# Report\n\n\`\`\`\nout\n\`\`\`\n\n\`\`\`\n${"t".repeat(300_000)}\n\`\`\`\n\n\`\`\`\nhidden\n\`\`\`\n`).toBe(true);
});

test("a notebook that isn't open is exported without making a .venv or starting a kernel", async () => {
  const project = join(root, "closed");
  mkdirSync(project);
  writeFileSync(join(project, "pyproject.toml"), '[project]\nname = "closed"\nversion = "0"\ndependencies = ["nb-no-such-package"]\n');
  const path = join(project, "demo.nb.py");
  writeFileSync(path, "# %% [md]\n# # Report\n\n# %%\nprint('out')\n");
  expect(await nb("export", path, "--to", "md")).toEqual({
    code: 0,
    out: "# Report\n\n```python\nprint('out')\n```\n",
    err: `nb: 1 code cell has not run in this server, so the report shows no output for them. Run "nb run ${path}" first to include them.\n`,
  });
  expect(readdirSync(project).sort()).toEqual(["demo.nb.py", "pyproject.toml"]);
}, 30_000);

test("a server of an older nb, which never says the replay is over, is reported instead of waited for", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Its health answer passes, so only its snapshot's protocol can refuse it.
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : Response.json({ ok: true, pid: process.pid, version: PROTOCOL_VERSION })),
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: "snapshot", path: "report.nb.py", cells: [] })); // no `protocol`
        ws.send(JSON.stringify({ type: "kernel", state: "idle" }));
      },
      message() {},
    },
  });
  await writeServerInfo(join(root, "old-state", "nb"), { port: server.port ?? 0, token: "t", pid: process.pid });
  try {
    expect(await nbWith("old-state", ["export", NOTEBOOK, "--to", "md"])).toEqual({ code: 1, out: "", err: `nb: ${OTHER_VERSION}\n` });
  } finally {
    await server.stop(true);
  }
});
