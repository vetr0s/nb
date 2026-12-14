// Drives the real `nb attach` command over a pipe. The tests share one server, which
// the first command starts, and each has its own project.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ClientOp, ServerBroadcast } from "@nb/protocol";
import { readServerInfo } from "@nb/server/state";
import { FakeClient } from "../../server/test/fixtures/fake-client.ts";
import { Entry } from "../src/attach.ts";

const MAIN = join(resolve(import.meta.dir, "../../.."), "packages/cli/src/main.ts");
const python = Bun.which(process.env.NB_TEST_PYTHON ?? "python3");

let root: string;
let project: string;
let projects = 0;
const cleanups: (() => void)[] = [];

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nb-attach-")));
});

afterAll(async () => {
  await nb("server", "stop");
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  project = join(root, `project-${++projects}`);
  mkdirSync(join(project, ".venv", "bin"), { recursive: true });
  writeFileSync(join(project, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(project, "pyproject.toml"), "");
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Start `nb` with a pipe for each stream. */
function spawn(args: string[], preload: string[] = []): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  return Bun.spawn([process.execPath, ...preload, MAIN, ...args], {
    cwd: root,
    env: { ...process.env, XDG_STATE_HOME: join(root, "state"), NB_PORT: "0" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

interface Result {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

async function nb(...args: string[]): Promise<Result> {
  const child = spawn(args);
  await child.stdin.end();
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: child.exitCode, out, err };
}

/** A running `nb attach`. */
interface Repl extends Result {
  readonly child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  type(text: string): void;
  /** End the input. Resolves once the command has ended. */
  end(): Promise<Result>;
  ended(): Promise<Result>;
}

function attach(path: string, preload: string[] = []): Repl {
  const child = spawn(["attach", path], preload);
  cleanups.push(() => child.kill("SIGKILL"));
  const said = { out: "", err: "" };
  const read = async (stream: ReadableStream<Uint8Array>, to: keyof typeof said): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) said[to] += decoder.decode(chunk, { stream: true });
  };
  const all = Promise.all([read(child.stdout, "out"), read(child.stderr, "err"), child.exited]);
  const ended = async (): Promise<Result> => {
    await all;
    return { code: child.exitCode, ...said };
  };
  return {
    child,
    get code() {
      return child.exitCode;
    },
    get out() {
      return said.out;
    },
    get err() {
      return said.err;
    },
    type(text) {
      child.stdin.write(text);
      void child.stdin.flush();
    },
    async end() {
      await child.stdin.end();
      return ended();
    },
    ended,
  };
}

/** Preloaded, so that a test can act before the wait for the rest of a block is over. */
const SLOW_TIMERS = ["--preload", join(import.meta.dir, "fixtures", "slow-timers.ts")];

/** As `attach`, for a command whose input is a terminal. Ctrl-c in one sends SIGINT. */
const attachTerminal = (path: string, preload: string[] = []): Repl => attach(path, ["--preload", join(import.meta.dir, "fixtures", "terminal.ts"), ...preload]);

/** Write a notebook of these cells and return its path. */
function notebook(...cells: string[]): string {
  const path = join(project, "demo.nb.py");
  writeFileSync(path, cells.map((cell) => `# %%\n${cell}\n`).join("\n"));
  return path;
}

async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await Bun.sleep(10);
}

const has = (file: string): boolean => existsSync(join(project, file));
/** Code that makes a file once it runs, and then runs until it is interrupted. */
const FOREVER = "import time; time.sleep(0.3); open('started', 'w').close(); exec('while True: pass')\n";

/** Join the notebook's session as a browser tab does. */
async function openTab(path: string): Promise<{ tab: FakeClient; send: (op: ClientOp) => void }> {
  const info = await readServerInfo(join(root, "state", "nb"));
  const tab = new FakeClient();
  const url = `ws://127.0.0.1:${info?.port}/ws?${new URLSearchParams({ project, path })}`;
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${info?.token}` } } as unknown as string[]);
  cleanups.push(() => ws.close());
  ws.onmessage = (event) => tab.send(JSON.parse(String(event.data)) as ServerBroadcast);
  await tab.next((m) => m.type === "joined");
  return { tab, send: (op) => ws.send(JSON.stringify(op)) };
}

/** The code of the notebook's scratch entries, for a client that joins now. */
async function scratch(path: string): Promise<string[]> {
  const { tab } = await openTab(path);
  return tab.got.flatMap((m) => (m.type === "scratch" ? m.entries.map((entry) => entry.source) : []));
}

test("code typed over a pipe runs in the live kernel as soon as it is complete, and lands in Scratch", async () => {
  const path = notebook("x = 5");
  const before = readFileSync(path, "utf8");
  expect(await nb("run", path)).toEqual({ code: 0, out: "", err: "" });

  const repl = attach(path);
  repl.type("x + 1\n"); // a variable of the cell that ran
  await until(() => repl.out === "6\n");
  repl.type("def double(n):\n    return n * 2\n\ny = double(\n    x\n)\n1 / 0\n");
  await until(() => repl.err.endsWith("ZeroDivisionError: division by zero\n"));
  repl.type("import sys; print(y); print('warn', file=sys.stderr)\n");
  await until(() => repl.out === "6\n10\n" && repl.err.endsWith("warn\n"));
  expect(await repl.end()).toMatchObject({ code: 0, out: "6\n10\n", err: expect.stringMatching(/^Traceback/) });

  const entries = ["x + 1\n", "def double(n):\n    return n * 2\n\n", "y = double(\n    x\n)\n", "1 / 0\n", "import sys; print(y); print('warn', file=sys.stderr)\n"];
  expect(await scratch("demo.nb.py")).toEqual(entries);
  expect(readFileSync(path, "utf8")).toBe(before);
  notebook("print(y)"); // the kernel keeps what was typed
  expect(await nb("run", path)).toEqual({ code: 0, out: "10\n", err: "" });
}, 15_000);

test("the end of the input ends the last entry, and blank lines and cell markers are no code", async () => {
  const path = notebook("x = 1");
  const repl = attach(path);
  repl.type("\n  \n# %% name=a\n\nx = 2\n# %%\nif x == 2:\n    print('two')\n# %% [md]\nfor i in range(2):\n    print(i)");
  expect(await repl.end()).toEqual({ code: 0, out: "two\n0\n1\n", err: "" });
  expect(await scratch("demo.nb.py")).toEqual(["x = 2\n", "if x == 2:\n    print('two')\n\n", "for i in range(2):\n    print(i)\n"]);
});

test("a blank line in a block doesn't split it", async () => {
  const path = notebook("x = 1");
  const repl = attach(path);
  const whole = "class A:\n    def f(self):\n        return 1\n\n    def g(self):\n        return 2\n\n";
  repl.type(`${whole}print(A().g())\n`);
  expect(await repl.end()).toEqual({ code: 0, out: "2\n", err: "" });
  expect(await scratch("demo.nb.py")).toEqual([whole, "print(A().g())\n"]);
});

test.each([
  ["else", "if False:\n print(1)\n\n\n print(2)\n\nelse:\n print(3)\n", "3\n"],
  ["elif", "if False:\n\tprint(1)\n\n  \n\tprint(2)\n\nelif(True):\n\tprint(3)\n", "3\n"],
  ["except and finally", "try:\n    1 / 0\n\nexcept ZeroDivisionError:\n    print('caught')\n\nfinally:\n    print('done')\n", "caught\ndone\n"],
])("%s after a blank line goes on with the block", async (_, source, out) => {
  const path = notebook("x = 1");
  const repl = attach(path);
  repl.type(source);
  expect(await repl.end()).toEqual({ code: 0, out, err: "" });
  expect(await scratch("demo.nb.py")).toEqual([source]);
});

test("a line that doesn't go on with the block starts the next entry", async () => {
  const path = notebook("x = 1");
  const repl = attach(path);
  const block = "if True:\n    print(1)\n";
  repl.type(`${block}\n# %%\n    print(2)\n${block}# %%\n    print(3)\n${block}\n# a note\nelse_x = 4\n${block}\nelse_x\n`);
  const { code, out, err } = await repl.end();
  expect({ code, out }).toEqual({ code: 0, out: "1\n1\n1\n1\n4\n" });
  expect(err.match(/^\w+Error: .*/gm)).toEqual(["IndentationError: unexpected indent", "IndentationError: unexpected indent"]);
  const ran = `${block}\n`;
  expect(await scratch("demo.nb.py")).toEqual([ran, "    print(2)\n", ran, "    print(3)\n", ran, "# a note\nelse_x = 4\n", ran, "else_x\n"]);
});

test("a block that may go on runs soon without any further input, and after more blank lines", async () => {
  const path = notebook("x = 1");
  const repl = attach(path);
  repl.type("for i in range(2):\n    print(i)\n\n");
  await until(() => repl.out === "0\n1\n");
  repl.type("if True:\n    print(2)\n\n  \n");
  await until(() => repl.out === "0\n1\n2\n");
  repl.type("if True:\n    print(3)\n");
  await until(() => {
    repl.type("\n");
    return repl.out === "0\n1\n2\n3\n";
  });
  expect(await repl.end()).toMatchObject({ code: 0, err: "" });
});

test("a blank line read once the wait for the rest of a block should be over runs the block without a warning", async () => {
  const repl = attach(notebook("x = 1"), SLOW_TIMERS);
  repl.type("1\n");
  await until(() => repl.out === "1\n");
  repl.type("if True:\n    print(2)\n\n");
  await Bun.sleep(300); // long enough to read them
  repl.type("\n");
  await until(() => repl.out === "1\n2\n");
  expect(await repl.end()).toEqual({ code: 0, out: "1\n2\n", err: "" });
});

test("a block that may go on runs when the input ends, but not after SIGTERM", async () => {
  const path = notebook("x = 1");
  const block = "if True:\n    print('ran')\n\n";
  const hold = async (): Promise<Repl> => {
    const repl = attach(path, SLOW_TIMERS);
    repl.type("1\n");
    await until(() => repl.out === "1\n");
    repl.type(block);
    await Bun.sleep(300); // long enough to read it
    return repl;
  };
  const stopped = await hold();
  stopped.child.kill("SIGTERM");
  expect(await stopped.ended()).toEqual({ code: 1, out: "1\n", err: "" });
  const read = await hold();
  expect(read.out).toBe("1\n");
  expect(await Promise.race([read.end(), Bun.sleep(1500)])).toEqual({ code: 0, out: "1\nran\n", err: "" }); // before the wait is over
  expect(await scratch("demo.nb.py")).toEqual(["1\n", "1\n", block]);
}, 15_000);

test("comments belong to the code right below them, and are no entry of their own", async () => {
  const path = notebook("x = 1");
  const repl = attach(path);
  repl.type("# load the data\n# in two steps\nx = 1\n# %% [md]\n# # Title\n#\n# Some text.\n# %%\n# a note\n  \nx + 1\n# the end");
  expect(await repl.end()).toEqual({ code: 0, out: "2\n", err: "" });
  expect(await scratch("demo.nb.py")).toEqual(["# load the data\n# in two steps\nx = 1\n", "x + 1\n"]);
});

test("a cell marker in a string or in brackets is part of the code", async () => {
  const path = notebook("x = 1");
  const repl = attach(path);
  repl.type('s = """a\n# %%\nb"""\ns\nlen([\n# %% none\n])\n');
  expect(await repl.end()).toEqual({ code: 0, out: "'a\\n# %%\\nb'\n0\n", err: "" });
  expect(await scratch("demo.nb.py")).toEqual(['s = """a\n# %%\nb"""\n', "s\n", "len([\n# %% none\n])\n"]);
});

test("a string of many lines runs soon", async () => {
  const repl = attach(notebook("x = 1"));
  repl.type(`s = """\n${"a line of a long string\n".repeat(20_000)}"""\nlen(s)\n`);
  expect(await repl.end()).toEqual({ code: 0, out: "480001\n", err: "" });
});

test.each([
  ["the code", FOREVER],
  ["a block that a blank line ended", `if True:\n    ${FOREVER}\n`],
])("ctrl-c over a pipe interrupts %s, and nothing after it is run", async (_, source) => {
  const path = notebook("x = 1");
  const repl = attach(path);
  repl.type(`x = 2\n${source}x = 3\n`);
  await until(() => has("started"));
  repl.child.kill("SIGINT"); // its input is still open
  const { code, out, err } = await repl.ended();
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toContain("KeyboardInterrupt");
  expect(err).toEndWith("nb: The code was interrupted. Nothing after it was run.\n");
  notebook("print(x)");
  expect(await nb("run", path)).toEqual({ code: 0, out: "2\n", err: "" });
}, 15_000);

test("ctrl-c over a pipe interrupts the entry that the end of the input completes, and the command fails", async () => {
  const repl = attach(notebook("x = 1"));
  repl.type(`if True:\n    ${FOREVER}`); // no blank line ends the block
  void repl.child.stdin.end();
  await until(() => has("started"));
  repl.child.kill("SIGINT");
  const { code, out, err } = await repl.ended();
  expect({ code, out }).toEqual({ code: 1, out: "" });
  expect(err).toEndWith("nb: The code was interrupted. Nothing after it was run.\n");
}, 15_000);

test.each(["SIGTERM", "SIGHUP"] as const)("%s ends the command, and the code that it runs", async (signal) => {
  const path = notebook("x = 1");
  for (const start of [attach, attachTerminal]) {
    const idle = start(path);
    idle.type("print('ran')\ndef f():\n");
    await until(() => idle.out.includes("ran\n"));
    await Bun.sleep(300); // long enough to read the next line
    idle.child.kill(signal);
    expect(await idle.ended()).toMatchObject({ code: 1, err: "" });

    const busy = start(path);
    busy.type(`${FOREVER}x = 2\n`);
    await until(() => has("started"));
    busy.child.kill(signal);
    const { code, err } = await busy.ended();
    expect({ code, err }).toEqual({ code: 1, err: expect.stringContaining("KeyboardInterrupt") });
    rmSync(join(project, "started"));
  }
  notebook("print(x)");
  expect((await nb("run", path)).err).toContain("NameError"); // nothing typed after the interrupted code ran
}, 30_000);

test("code dropped from the queue ends a command that reads a pipe, and says so without talk of a cell", async () => {
  const path = notebook(FOREVER.trim());
  await nb("run", path, "--cell", "9"); // only opens the notebook
  const { tab, send } = await openTab("demo.nb.py");
  send({ type: "run", cellIds: ["c1"] });
  await until(() => has("started"));
  const repl = attach(path);
  const queued = tab.next((m) => m.type === "scratch");
  repl.type("1\n2\n");
  await queued;
  repl.child.kill("SIGINT");
  expect(await repl.ended()).toEqual({ code: 1, out: "", err: "nb: The code was not run, because it was cancelled first. Run it again if you need it.\n" });
  expect(await scratch("demo.nb.py")).toEqual([]);
  send({ type: "interrupt" });
}, 15_000);

test("code that kills the kernel is followed by code in a new one, with a notice", async () => {
  const repl = attach(notebook("x = 1"));
  repl.type("x = 2\nimport os; os._exit(3)\n'x' in globals()\n");
  expect(await repl.end()).toEqual({
    code: 0,
    out: "False\n",
    err: "KernelDied: The kernel stopped (exit code 3) while this cell ran.\nnb: The kernel was restarted, so variables and imports from earlier runs are gone.\n",
  });
});

test("a tab hears how many nb attach and nb run are connected, and nb status isn't one", async () => {
  const path = notebook("x = 1");
  const repl = attach(path);
  repl.type("print('ready')\n");
  await until(() => repl.out === "ready\n");
  const { tab } = await openTab("demo.nb.py");
  const terms = (): number[] => tab.got.flatMap((m) => (m.type === "terms" ? [m.count] : []));
  expect(tab.types().slice(-2)).toEqual(["terms", "joined"]);
  expect(terms()).toEqual([1]);
  expect((await nb("status", path)).code).toBe(0);
  expect((await nb("run", path)).code).toBe(0);
  await until(() => terms().length >= 3);
  expect(await repl.end()).toMatchObject({ code: 0 });
  await until(() => terms().at(-1) === 0);
  expect(terms()).toEqual([1, 2, 1, 0]);
}, 15_000);

test("a server that has stopped ends the command at the next code", async () => {
  const repl = attach(notebook("x = 1"));
  repl.type("print('ran')\n");
  await until(() => repl.out === "ran\n");
  await nb("server", "stop");
  repl.type("print('never')\n");
  expect(await repl.ended()).toEqual({ code: 1, out: "ran\n", err: expect.stringMatching(/^nb: The nb server stopped.*\n$/) });
});

describe("in a terminal", () => {
  test("a prompt asks for code, and for the rest of it", async () => {
    const repl = attachTerminal(notebook("x = 1"));
    await until(() => repl.out === ">>> ");
    repl.type("\n");
    await until(() => repl.out === ">>> >>> ");
    repl.type("if True:\n");
    await until(() => repl.out === ">>> >>> ... ");
    repl.type("    print('yes')\n\n");
    await until(() => repl.out === ">>> >>> ... ... yes\n>>> ");
    expect(await repl.end()).toEqual({ code: 0, out: ">>> >>> ... ... yes\n>>> \n", err: "" });
  });

  test("ctrl-c drops half-typed code or interrupts what runs, and code can be typed again", async () => {
    const path = notebook("x = 1");
    const repl = attachTerminal(path);
    await until(() => repl.out === ">>> ");
    repl.type("x = [\n");
    await until(() => repl.out === ">>> ... ");
    repl.child.kill("SIGINT");
    await until(() => repl.out === ">>> ... \n>>> ");
    repl.type(FOREVER + "open('never', 'w').close()\n".repeat(40_000)); // more than is read at once
    await until(() => has("started"));
    repl.child.kill("SIGINT");
    await until(() => repl.out === ">>> ... \n>>> >>> " && repl.err.includes("KeyboardInterrupt"));
    repl.type("1 + 1\n");
    await until(() => repl.out === ">>> ... \n>>> >>> 2\n>>> ");
    expect(await repl.end()).toMatchObject({ code: 0 });
    expect(await scratch("demo.nb.py")).toEqual([FOREVER, "1 + 1\n"]); // none of the lines typed behind it
  }, 15_000);

  test("a block that may go on waits for the rest, and ctrl-c drops it", async () => {
    const path = notebook("x = 1");
    const repl = attachTerminal(path, SLOW_TIMERS);
    repl.type("if True:\n    print(1)\n\n");
    await Bun.sleep(500); // long enough to start and to read them
    repl.type("    print(2)\n");
    await until(() => repl.out === ">>> ... ... ... ");
    repl.type("\n1 + 2\n");
    await until(() => repl.out === ">>> ... ... ... 1\n2\n>>> 3\n>>> ");
    repl.type("if True:\n    print(3)\n\n");
    await Bun.sleep(300); // long enough to read them
    expect(repl.out).toEndWith("3\n>>> ... ... ");
    repl.child.kill("SIGINT");
    await Bun.sleep(2000); // until the wait is over
    expect(repl.out).toEndWith("3\n>>> ... ... \n>>> ");
    repl.type("1 + 1\n");
    await until(() => repl.out.endsWith("3\n>>> ... ... \n>>> 2\n>>> "));
    expect(await repl.end()).toMatchObject({ code: 0, err: "" });
    expect(await scratch("demo.nb.py")).toEqual(["if True:\n    print(1)\n\n    print(2)\n\n", "1 + 2\n", "1 + 1\n"]);
  }, 15_000);

  test("each further ctrl-c interrupts code that caught the one before, and lines typed behind it don't run", async () => {
    const repl = attachTerminal(notebook("x = 1"));
    const stubborn = `try:
    try:
        open('started', 'w').close()
        while True: pass
    except KeyboardInterrupt:
        open('caught', 'w').close()
        while True: pass
except KeyboardInterrupt:
    print('done')

`;
    repl.type(`${stubborn}1 + 1\n`);
    for (const file of ["started", "caught"]) {
      await until(() => has(file));
      repl.child.kill("SIGINT");
    }
    await until(() => repl.out.endsWith("done\n>>> "));
    repl.type("2 + 2\n");
    await until(() => repl.out.endsWith("done\n>>> 4\n>>> "));
    expect(await repl.end()).toMatchObject({ code: 0, err: "" });
    expect(await scratch("demo.nb.py")).toEqual([stubborn, "2 + 2\n"]);
  }, 15_000);

  test("another client's restart is told at the prompt, and refused code at the next one", async () => {
    const path = notebook(FOREVER.trim());
    const repl = attachTerminal(path);
    await until(() => repl.out === ">>> ");
    const { tab, send } = await openTab("demo.nb.py");
    const notice = "nb: The kernel was restarted, so variables and imports from earlier runs are gone.\n";
    send({ type: "restart" });
    await until(() => repl.out === ">>> \n>>> " && repl.err === notice);

    send({ type: "run", cellIds: ["c1"] });
    await until(() => has("started"));
    const queued = tab.next((m) => m.type === "scratch");
    repl.type("1\nprint('never')\n");
    await queued;
    send({ type: "interrupt" });
    await until(() => repl.out === ">>> \n>>> >>> ");
    repl.type("1 + 1\n");
    const refused = "nb: The code was not run, because the notebook was interrupted first. Run it again.\n";
    expect(await repl.end()).toEqual({ code: 0, out: ">>> \n>>> >>> 2\n>>> \n", err: notice + refused });
  }, 15_000);

  test("SIGTERM while code waits for another client's run ends the command, with no prompt after the refusal", async () => {
    const path = notebook(FOREVER.trim());
    const repl = attachTerminal(path);
    await until(() => repl.out === ">>> ");
    const { tab, send } = await openTab("demo.nb.py");
    send({ type: "run", cellIds: ["c1"] });
    await until(() => has("started"));
    const queued = tab.next((m) => m.type === "scratch");
    repl.type("1\n");
    await queued;
    repl.child.kill("SIGTERM");
    const refused = "nb: The code was not run, because it was cancelled first. Run it again if you need it.\n";
    expect(await repl.ended()).toEqual({ code: 1, out: ">>> ", err: refused });
    send({ type: "interrupt" });
  }, 15_000);
});

test("a command that can't be run says why", async () => {
  for (const [args, message] of [
    [[], "nb attach <file>"],
    [["a.nb.py", "b.nb.py"], "nb attach <file>"],
    [[join(project, "missing.nb.py")], "missing.nb.py could not be opened"],
  ] as [string[], string][]) {
    expect(await nb("attach", ...args)).toEqual({ code: 1, out: "", err: expect.stringContaining(message) });
  }
});

/** Whether the last line of `source` ends an entry that starts with the first. */
function isComplete(source: string): boolean {
  const entry = new Entry();
  return source.split("\n").slice(0, -1).map((line) => entry.add(line)).at(-1) === true;
}

test.each([
  "x = 1\n",
  "\n",
  "  \n",
  "# a note\n\n",
  "# a (comment:\nx = 1\n",
  "x = '(' # [\n",
  's = "never closed (\n', // Python says what is wrong
  "x = [1,\n  2]\n",
  "d = {'a':\n  1}\n",
  "x = [\n  i\n  for i in y\n]\n",
  "x = [\ni\nfor i in y\n]\n",
  '"""doc"""\n',
  "'''it's \"fine\" ('''\n",
  's = """\n\n"""\n',
  "s = 'a\\'b('\n",
  "s = 'a\\\nb'\n",
  "s = 'a\\\n'' ('\n",
  "x = 1 + \\\n  2\n",
  "# not a continuation \\\nx = 1\n",
  "f = lambda: 1\n",
  "format = 1\n",
  "y = x[1:\n]\n",
  ")\n",
  "def f():\n    return 1\n\n",
  "if x: y\n\n",
  "@d\ndef f(): pass\n\n",
])("Python has all of %j", (source) => {
  expect(isComplete(source)).toBe(true);
});

test.each([
  "# a note\n",
  "x = [1,\n",
  "f(\n\n",
  "d = {'a': [1, 2],\n",
  's = """doc\n',
  "s = '''a\\'''\n\n",
  "x = 1 + \\\n",
  "s = 'a\\\n",
  "def f():\n",
  "def f():\n    return 1\n",
  "if x: y\n",
  "for i in y:  # note\n",
  "match x:\n",
  "@d\n",
  "class A: pass\n",
  "async def f():\n    # comment\n",
  "def f():\n# at the margin\n",
  "try:\n    x\nexcept E:\n    y\n",
  'def f():\n    """doc\n\n',
])("Python would read on after %j", (source) => {
  expect(isComplete(source)).toBe(false);
});
