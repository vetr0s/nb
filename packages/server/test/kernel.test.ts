import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KernelMessage } from "@nb/protocol";
import { KERNEL_PATH, KernelProcess } from "../src/kernel/process.ts";

// Drives a real kernel with the system python, as a session will.
const python = process.env.NB_TEST_PYTHON ?? "python3";
const kernels: KernelProcess[] = [];
const dirs: string[] = [];

function start(options: { python?: string; kernelPath?: string } = {}): KernelProcess {
  const cwd = mkdtempSync(join(tmpdir(), "nb-kernel-"));
  dirs.push(cwd);
  const kernel = new KernelProcess({ python, cwd, env: { NB_BLOB_DIR: join(cwd, "blobs") }, ...options });
  kernels.push(kernel);
  return kernel;
}

afterEach(async () => {
  await Promise.all(kernels.splice(0).map((k) => k.shutdown()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Collect the messages of one run, until its done. `onFirst` fires on the first message. */
function run(kernel: KernelProcess, execId: string, code: string, onFirst?: () => void): Promise<KernelMessage[]> {
  return new Promise((resolve) => {
    const messages: KernelMessage[] = [];
    const off = kernel.onMessage((message) => {
      if (!("exec_id" in message) || message.exec_id !== execId) return;
      messages.push(message);
      if (messages.length === 1) onFirst?.();
      if (message.type === "done") {
        off();
        resolve(messages);
      }
    });
    kernel.send({ type: "execute", exec_id: execId, code });
  });
}

function textResult(messages: KernelMessage[]): string | undefined {
  const result = messages.find((m) => m.type === "result");
  if (result?.type !== "result") return undefined;
  const plain = result.data.find((d) => d.mime === "text/plain");
  return plain?.text;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("KernelProcess", () => {
  test("runs code and keeps state between runs", async () => {
    const kernel = start();
    await run(kernel, "e1", "x = 40");
    expect(textResult(await run(kernel, "e2", "x + 2"))).toBe("42");
  });

  test("interrupt stops the running cell and the kernel keeps its state", async () => {
    const kernel = start();
    await run(kernel, "e1", "x = 1");
    const messages = await run(kernel, "e2", "import time\nprint('go')\nwhile True: time.sleep(0.01)", () =>
      kernel.interrupt(),
    );
    const done = messages.at(-1);
    expect(done?.type === "done" && done.status).toBe("interrupted");
    expect(messages.some((m) => m.type === "error" && m.ename === "KeyboardInterrupt")).toBe(true);
    expect(textResult(await run(kernel, "e3", "x"))).toBe("1");
  });

  test("interrupting an idle kernel does nothing", async () => {
    const kernel = start();
    await run(kernel, "e1", "x = 1");
    kernel.interrupt();
    await Bun.sleep(100);
    expect(textResult(await run(kernel, "e2", "x"))).toBe("1");
  });

  test("restart starts a fresh process and loses in-memory state", async () => {
    const kernel = start();
    const exits: unknown[] = [];
    kernel.onExit((code) => exits.push(code));
    await run(kernel, "e1", "x = 1");
    const before = kernel.pid;
    await kernel.restart();
    expect(kernel.pid).not.toBe(before);
    const messages = await run(kernel, "e2", "x");
    expect(messages.some((m) => m.type === "error" && m.ename === "NameError")).toBe(true);
    expect(exits).toEqual([]); // a restart is not a crash
  });

  test("restart while a cell runs", async () => {
    const kernel = start();
    kernel.send({ type: "execute", exec_id: "e1", code: "while True: pass" });
    await kernel.restart();
    expect(textResult(await run(kernel, "e2", "1 + 1"))).toBe("2");
  });

  test("a kernel that dies on its own is reported", async () => {
    const kernel = start();
    const exited = new Promise<number | null>((resolve) => kernel.onExit((code) => resolve(code)));
    kernel.send({ type: "execute", exec_id: "e1", code: "import os\nos._exit(3)" });
    expect(await exited).toBe(3);
  });

  test("concurrent restarts leave exactly one live process", async () => {
    // A kernel file only this test uses, so its processes can be counted.
    const dir = mkdtempSync(join(tmpdir(), "nb-kernel-copy-"));
    dirs.push(dir);
    const kernelPath = join(dir, "kernel.py");
    // Each process leaves its pid, since `ps` can't run in a sandbox.
    writeFileSync(kernelPath, `import os\nopen(os.path.join(${JSON.stringify(dir)}, f"{os.getpid()}.pid"), "w").close()\n${readFileSync(KERNEL_PATH, "utf8")}`);
    const kernel = start({ kernelPath });
    await Promise.all([kernel.restart(), kernel.restart(), kernel.restart()]);
    expect(textResult(await run(kernel, "e1", "1 + 1"))).toBe("2");
    const live = (): number => readdirSync(dir).filter((f) => f.endsWith(".pid") && isAlive(parseInt(f))).length;
    expect(live()).toBe(1);
    await kernel.shutdown();
    expect(live()).toBe(0);
  });

  test("a missing interpreter is reported, not thrown", async () => {
    const kernel = start({ python: "/nonexistent/nb-test/python" });
    const exited = new Promise<string | undefined>((resolve) => kernel.onExit((_code, _signal, error) => resolve(error)));
    kernel.send({ type: "execute", exec_id: "e1", code: "1" }); // dropped, not a crash
    expect(await exited).toContain("Python was not found at /nonexistent/nb-test/python");
    await kernel.shutdown();
  });
});
