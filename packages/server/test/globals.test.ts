// The `globals` op: the session asks the kernel for its globals and answers only the client that asked, and every
// request gets an answer, an empty one when no kernel is there to give it.
import { afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { GlobalInfo, KernelMessage, KernelRequest } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { Session, type SessionKernel } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A kernel that keeps the requests it gets, and says what the test tells it to. */
class FakeKernel implements SessionKernel {
  private listener: (message: KernelMessage) => void = () => {};
  private exitListener: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
  readonly ready = true;
  readonly got: KernelRequest[] = [];

  send(request: KernelRequest): void {
    this.got.push(request);
  }
  onMessage(listener: typeof this.listener): () => void {
    this.listener = listener;
    return () => {};
  }
  onExit(listener: typeof this.exitListener): () => void {
    this.exitListener = listener;
    return () => {};
  }
  interrupt(): void {}
  async restart(): Promise<undefined> {}
  async stop(): Promise<void> {}
  async shutdown(): Promise<void> {}

  say(message: KernelMessage): void {
    this.listener(message);
  }
  exit(): void {
    this.exitListener(1, null);
  }
  /** The req_id of each `globals` request so far. */
  asked(): string[] {
    return this.got.flatMap((request) => (request.type === "globals" ? [request.req_id] : []));
  }
}

function setup(): { session: Session; a: FakeClient; b: FakeClient; kernel: FakeKernel } {
  const kernel = new FakeKernel();
  const db = openDb(":memory:");
  const session = new Session({ project: tmpdir(), path: "demo.nb.py", text: "# %%\nx = 1\n", kernel, db });
  cleanups.push(() => db.close());
  cleanups.push(() => session.stopWatching());
  const a = new FakeClient();
  const b = new FakeClient();
  session.join(a);
  session.join(b);
  a.clear();
  b.clear();
  return { session, a, b, kernel };
}

const DF: GlobalInfo = { name: "df", type: "DataFrame", shape: [150, 5], columns: [{ name: "species", dtype: "object" }] };

test("the kernel is asked, and only the client that asked gets the answer", () => {
  const { session, a, b, kernel } = setup();
  session.apply(a, { type: "globals" });
  const [reqId] = kernel.asked();
  expect(kernel.asked()).toEqual([expect.any(String)]);
  expect(a.got).toEqual([]);
  kernel.say({ type: "globals_reply", req_id: reqId!, globals: [DF] });
  expect(a.got).toEqual([{ type: "globals", globals: [DF] }]);
  expect(b.got).toEqual([]);
});

test("each answer goes to the client whose request it answers", () => {
  const { session, a, b, kernel } = setup();
  session.apply(a, { type: "globals" });
  session.apply(b, { type: "globals" });
  const [first, second] = kernel.asked();
  expect(first).not.toBe(second);
  kernel.say({ type: "globals_reply", req_id: second!, globals: [] });
  kernel.say({ type: "globals_reply", req_id: first!, globals: [DF] });
  expect(a.got).toEqual([{ type: "globals", globals: [DF] }]);
  expect(b.got).toEqual([{ type: "globals", globals: [] }]);
});

test("a kernel that is gone has no globals, so the answer is empty at once", () => {
  const { session, a, kernel } = setup();
  kernel.exit();
  a.clear();
  session.apply(a, { type: "globals" });
  expect(a.got).toEqual([{ type: "globals", globals: [] }]);
  expect(kernel.asked()).toEqual([]);
});

test("a request that the kernel can't answer any more, as it died or restarted, gets an empty answer", async () => {
  for (const lose of ["exit", "restart"] as const) {
    const { session, a, b, kernel } = setup();
    session.apply(a, { type: "globals" });
    const [reqId] = kernel.asked();
    if (lose === "exit") kernel.exit();
    else session.apply(b, { type: "restart" });
    await Bun.sleep(0);
    expect(a.got.filter(({ type }) => type === "globals")).toEqual([{ type: "globals", globals: [] }]);
    kernel.say({ type: "globals_reply", req_id: reqId!, globals: [DF] }); // too late
    expect(a.got.filter(({ type }) => type === "globals")).toEqual([{ type: "globals", globals: [] }]);
    expect(b.got.filter(({ type }) => type === "globals")).toEqual([]);
  }
});

test("asking runs no cell", () => {
  const { session, a, kernel } = setup();
  session.apply(a, { type: "globals" });
  expect(kernel.got.map(({ type }) => type)).toEqual(["globals"]);
  expect(a.got).toEqual([]);
});
