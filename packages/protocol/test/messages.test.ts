import { expect, test } from "bun:test";
import { PROTOCOL_VERSION, type ClientOp, type GlobalInfo, type KernelMessage, type KernelRequest, type OutputData, type ServerBroadcast } from "../src/index.ts";

// At least one sample per message type. Keyed by `type`, so adding a variant
// to a union without a sample here fails the typecheck, and a sample with a
// wrong or missing field fails it too.
type Samples<U extends { type: string }> = { [T in U["type"]]: Extract<U, { type: T }>[] };

const GLOBALS: GlobalInfo[] = [
  { name: "df", type: "DataFrame", shape: [150, 5], columns: [{ name: "sepal_length", dtype: "float64" }, { name: "species", dtype: "object" }] },
  { name: "a", type: "ndarray", shape: [3, 4] },
  { name: "n", type: "int" },
];

const kernelRequests: Samples<KernelRequest> = {
  execute: [
    { type: "execute", exec_id: "e1", code: "x = 1\nx" },
    { type: "execute", exec_id: "e2", code: "df.plot()", pin: { path: "figures/petal.svg", scale: 2 } },
    { type: "execute", exec_id: "e3", code: "df.plot()", pin: { path: "figures/petal.png", size: { width: 800, height: 500 }, scale: 2 } },
  ],
  complete: [{ type: "complete", req_id: "c1", code: "import o", cursor: 8 }],
  inspect: [{ type: "inspect", req_id: "i1", code: "len(", cursor: 3 }],
  globals: [{ type: "globals", req_id: "g1" }],
  shutdown: [{ type: "shutdown" }],
};

const kernelMessages: Samples<KernelMessage> = {
  ready: [{ type: "ready" }],
  started: [{ type: "started", exec_id: "e1" }],
  stream: [
    { type: "stream", exec_id: "e1", name: "stdout", text: "hello\n" },
    { type: "stream", exec_id: "e1", name: "stderr", text: "warning: ünïcode ✓\n" },
  ],
  display: [
    {
      type: "display",
      exec_id: "e2",
      data: [
        { mime: "image/png", blob: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" },
        { mime: "text/plain", text: "<Figure size 640x480>" },
      ],
    },
  ],
  result: [
    {
      type: "result",
      exec_id: "e1",
      data: [
        { mime: "text/html", text: "<table><tr><td>1</td></tr></table>" },
        { mime: "text/csv", text: ",a\n0,1\n" },
        { mime: "application/vnd.nb.shape", text: "1×1" },
        { mime: "application/vnd.nb.columns", text: "index,number" },
      ],
    },
  ],
  error: [
    {
      type: "error",
      exec_id: "e1",
      ename: "ZeroDivisionError",
      evalue: "division by zero",
      traceback: ['  File "<cell>", line 1, in <module>', "ZeroDivisionError: division by zero"],
    },
    { type: "error", exec_id: null, ename: "ProtocolError", evalue: "unknown message type 'bogus'", traceback: [] },
  ],
  done: [
    { type: "done", exec_id: "e1", status: "ok", reads: ["data/iris.csv"] },
    { type: "done", exec_id: "e2", status: "interrupted", reads: [] },
    { type: "done", exec_id: "e3", status: "ok", reads: [], pin_error: "figures/a.svg was not written, because the cell shows no figure. Show one, or change its pin." },
    { type: "done", exec_id: "e4", status: "ok", reads: ["/p/out.csv"], writes: ["/p/out.csv", "/p/log.txt"] },
    { type: "done", exec_id: "e5", status: "ok", reads: [], imports: ["/p/helper.py", "/p/util.py"], old_imports: ["/p/helper.py"] },
  ],
  vars: [
    { type: "vars", exec_id: "e1", vars: [{ name: "df", type: "DataFrame", summary: "150×5" }] },
    { type: "vars", exec_id: "e2", vars: [], removed: ["df"] },
  ],
  complete_reply: [{ type: "complete_reply", req_id: "c1", matches: ["os", "operator"], start: 7, end: 8 }],
  inspect_reply: [
    { type: "inspect_reply", req_id: "i1", text: "Return the number of items in a container." },
    { type: "inspect_reply", req_id: "i2", text: null },
  ],
  globals_reply: [
    { type: "globals_reply", req_id: "g1", globals: GLOBALS },
    { type: "globals_reply", req_id: "g2", globals: [] },
  ],
};

const clientOps: Samples<ClientOp> = {
  edit: [{ type: "edit", cellId: "c1", source: "x = 2\n", version: 0 }],
  insert: [
    { type: "insert", after: null, kind: "md", source: "# Title\n" },
    { type: "insert", after: "c1", kind: "code", source: "" },
  ],
  move: [{ type: "move", cellId: "c2", after: null }],
  delete: [{ type: "delete", cellId: "c2" }],
  pin: [
    { type: "pin", cellId: "c2", path: "figures/petal.svg", size: null },
    { type: "pin", cellId: "c2", path: "figures/petal.svg", size: "800 × 500" },
    { type: "pin", cellId: "c2", path: null, size: null },
  ],
  run: [{ type: "run", cellIds: ["c1", "c2"] }],
  interrupt: [{ type: "interrupt" }],
  cancel: [{ type: "cancel" }],
  restart: [{ type: "restart" }],
  install: [{ type: "install", package: "pyyaml" }, { type: "install", package: "setuptools", restart: true }],
  scratch: [{ type: "scratch", source: "df.head()\n" }],
  promote: [{ type: "promote", entryId: "c4" }],
  history: [{ type: "history", cellId: "c2" }],
  fileHistory: [{ type: "fileHistory" }],
  restore: [{ type: "restore", id: 3 }],
  globals: [{ type: "globals" }],
  complete: [{ type: "complete", reqId: 1, code: "df.pe", cursor: 5 }],
  inspect: [{ type: "inspect", reqId: 2, code: "df.groupby", cursor: 5 }],
};

const broadcasts: Samples<ServerBroadcast> = {
  snapshot: [
    {
      type: "snapshot",
      protocol: 1,
      path: "examples/iris/iris.nb.py",
      version: 2,
      env: { tool: "uv", python: "3.12" },
      cells: [
        { id: "c1", kind: "code", source: "import pandas as pd\n", attrs: [] },
        {
          id: "c2",
          kind: "code",
          source: "df.plot()\n",
          title: "Plot petals",
          attrs: [
            { key: "pin", value: "figures/petal.svg", raw: 'pin="figures/petal.svg"' },
            { key: "hide", value: null, raw: "hide" },
          ],
        },
      ],
    },
  ],
  cellEdited: [{ type: "cellEdited", cellId: "c1", source: "x = 2\n" }],
  cellAttrs: [
    { type: "cellAttrs", cellId: "c2", attrs: [{ key: "pin", value: "a b.svg", raw: "pin='a b.svg'" }] },
    { type: "cellAttrs", cellId: "c2", attrs: [] },
  ],
  cellInserted: [
    { type: "cellInserted", after: "c1", cell: { id: "c3", kind: "md", source: "Notes\n", attrs: [] } },
  ],
  cellMoved: [{ type: "cellMoved", cellId: "c3", after: null }],
  cellDeleted: [{ type: "cellDeleted", cellId: "c3" }],
  runStarted: [
    { type: "runStarted", cellId: "c1", seq: 7, source: "x = 1\n" },
    { type: "runStarted", cellId: "c1", seq: 8, source: "x = 2\n", yours: true },
  ],
  output: [
    { type: "output", cellId: "c1", seq: 7, output: { kind: "stream", name: "stdout", text: "hi\n" } },
    { type: "output", cellId: "c1", seq: 7, output: { kind: "result", data: [{ mime: "text/plain", text: "2" }] } },
    {
      type: "output",
      cellId: "c1",
      seq: 7,
      output: { kind: "error", ename: "NameError", evalue: "name 'y' is not defined", traceback: [] },
    },
    {
      type: "output",
      cellId: "c1",
      seq: 7,
      output: {
        kind: "error",
        ename: "ModuleNotFoundError",
        evalue: "No module named 'yaml'",
        traceback: [],
        install: { package: "pyyaml", message: "The module yaml isn't installed. Install the package pyyaml, then run the cell again." },
      },
    },
    {
      type: "output",
      cellId: "c1",
      seq: 7,
      output: {
        kind: "error",
        ename: "ModuleNotFoundError",
        evalue: "No module named 'distutils'",
        traceback: [],
        install: { package: "setuptools", message: "Install the package setuptools, then restart the kernel and run the cell again.", restart: true },
      },
    },
    {
      type: "output",
      cellId: "c1",
      seq: 7,
      output: {
        kind: "error",
        ename: "ModuleNotFoundError",
        evalue: "No module named 'near'",
        traceback: [],
        hint: "Cells import from the project folder, so they don't find notes/near.py. Move it there, then run the cell again.",
      },
    },
  ],
  install: [
    { type: "install", package: "pyyaml", state: "installing", message: "Installing pyyaml in /p/.venv." },
    { type: "install", package: "pyyaml", state: "installed", message: "Installed pyyaml in /p/.venv. Run the cells that need it." },
    { type: "install", package: "pandsa", state: "failed", message: "pandsa could not be installed. Fix the problem below, then try again.\nno such package" },
  ],
  scratch: [{ type: "scratch", entries: [{ id: "c4", source: "df.head()\n", at: 1781190000000 }] }],
  scratchRemoved: [{ type: "scratchRemoved", entryId: "c4" }],
  terms: [{ type: "terms", count: 1 }],
  runFinished: [
    { type: "runFinished", cellId: "c1", seq: 7, status: "error", reads: [] },
    { type: "runFinished", cellId: "c1", seq: 8, status: "ok", reads: [], unrecorded: "The cell's run was not fully recorded: disk is full. Fix this, then run the cell again to record it." },
    { type: "runFinished", cellId: "c1", seq: 9, status: "ok", reads: [], pinError: "nb can't pin to a.txt. Pin to a .svg, .png, .pdf or .csv file." },
    {
      type: "runFinished",
      cellId: "c1",
      seq: 10,
      status: "ok",
      reads: [],
      oldImports: "helper.py changed after the kernel imported it, so this run used the old code. Restart the kernel, then run the cell again.",
    },
  ],
  pins: [
    { type: "pins", cells: [{ cellId: "c2", state: "synced" }, { cellId: "c3", state: "stale" }] },
    { type: "pins", cells: [] },
  ],
  vars: [{ type: "vars", cellId: "c1", vars: [{ name: "x", type: "int", summary: "2" }] }],
  freshness: [
    {
      type: "freshness",
      cells: [
        { cellId: "c1", state: "fresh" },
        { cellId: "c2", state: "order" },
      ],
    },
  ],
  kernel: [
    { type: "kernel", state: "busy" },
    { type: "kernel", state: "stopped", message: "Kernel stopped after 30 min idle; in-memory state was lost. Re-run cells to rebuild it." },
  ],
  conflict: [{ type: "conflict", cellId: "c4", message: "This cell changed in the file while it was edited here. Keep one version and delete the other." }],
  save: [
    { type: "save", error: "The notebook could not be saved: no space left on device. Free some space, then edit any cell to save again." },
    { type: "save", error: null },
  ],
  openFailed: [{ type: "openFailed", message: "/p/a.nb.py could not be read. Check that the file exists, then open it again." }],
  joined: [{ type: "joined" }],
  history: [
    {
      type: "history",
      cellId: "c2",
      versions: [
        { seq: 3, at: 1781190000000, source: null, outputs: [{ kind: "stream", name: "stdout", text: "1\n" }] },
        {
          seq: 7,
          at: 1781190300000,
          source: "Picture(480, 200)\n",
          outputs: [{ kind: "display", data: [{ mime: "image/png", blob: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" }] }],
        },
      ],
    },
    { type: "history", cellId: "c3", versions: [] },
  ],
  fileHistory: [
    { type: "fileHistory", versions: [{ id: 3, at: 1781190000000 }, { id: 7, at: 1781190300000 }] },
    { type: "fileHistory", versions: [] },
  ],
  globals: [
    { type: "globals", globals: GLOBALS },
    { type: "globals", globals: [] },
  ],
  complete: [
    { type: "complete", reqId: 1, matches: ["petal_length", "petal_width"], start: 3, end: 5 },
    { type: "complete", reqId: 3, matches: [], start: 0, end: 0 },
  ],
  inspect: [
    { type: "inspect", reqId: 2, text: "f(x)\n\nDoc." },
    { type: "inspect", reqId: 4, text: null },
  ],
  rejected: [
    { type: "rejected", op: { type: "edit", cellId: "gone", source: "", version: 1 }, message: "That cell was deleted by another client. Reload to see the current notebook." },
    { type: "rejected", op: { type: "run", cellIds: ["c2"] }, message: "The code was not run, because the kernel was restarted first. Run it again." },
  ],
};

const groups = { kernelRequests, kernelMessages, clientOps, broadcasts };

for (const [group, byType] of Object.entries(groups)) {
  for (const [type, samples] of Object.entries(byType)) {
    test(`${group}: ${type} samples are tagged correctly and round-trip JSON`, () => {
      expect(samples.length).toBeGreaterThan(0);
      for (const msg of samples as { type: string }[]) {
        expect(msg.type).toBe(type);
        expect(JSON.parse(JSON.stringify(msg))).toEqual(msg);
      }
    });
  }
}

test("the protocol version counts complete and inspect", () => {
  expect(PROTOCOL_VERSION).toBe(5);
});

test("kernel messages fit on one NDJSON line", () => {
  const all = [...Object.values(kernelRequests), ...Object.values(kernelMessages)].flat();
  for (const msg of all) {
    const line = JSON.stringify(msg);
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toEqual(msg);
  }
});

test("binary output carries only a sha256 hash", () => {
  for (const msg of [...kernelMessages.display, ...kernelMessages.result]) {
    for (const d of msg.data) {
      if ("blob" in d) expect(d.blob).toMatch(/^[0-9a-f]{64}$/);
    }
  }
});

test("an output is inline text or a blob hash, never both", () => {
  // @ts-expect-error: binary must not travel inline next to its hash
  const both: OutputData = { mime: "image/png", text: "iVBORw0KGgo=", blob: "ab" };
  expect(both.mime).toBe("image/png");
});
