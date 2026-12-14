// The `globals`, `complete` and `inspect` ops: the session asks the kernel and answers only the client that asked, and
// every request gets an answer, an empty one when no kernel is there to give it. `complete` and `inspect` are answered
// empty at once while the kernel isn't idle, as it reads them only between runs.
import { afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { GlobalInfo, KernelMessage, KernelRequest, ServerBroadcast } from "@nb/protocol";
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
  /** The req_id of each request of this type so far. */
  asked(type: "globals" | "complete" | "inspect" = "globals"): string[] {
    return this.got.flatMap((request) => (request.type === type ? [request.req_id] : []));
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
  const asks = ["globals", "complete", "inspect"];
  for (const lose of ["exit", "restart"] as const) {
    const { session, a, b, kernel } = setup();
    session.apply(a, { type: "globals" });
    session.apply(a, { type: "complete", reqId: 4, code: "df.pe", cursor: 5 });
    session.apply(a, { type: "inspect", reqId: 5, code: "df.pe", cursor: 9 });
    const [globalsId] = kernel.asked();
    const [completeId] = kernel.asked("complete");
    const [inspectId] = kernel.asked("inspect");
    if (lose === "exit") kernel.exit();
    else session.apply(b, { type: "restart" });
    await Bun.sleep(0);
    const empty: ServerBroadcast[] = [
      { type: "globals", globals: [] },
      { type: "complete", reqId: 4, matches: [], start: 5, end: 5 },
      { type: "inspect", reqId: 5, text: null },
    ];
    expect(a.got.filter(({ type }) => asks.includes(type))).toEqual(empty);
    // too late
    kernel.say({ type: "globals_reply", req_id: globalsId!, globals: [DF] });
    kernel.say({ type: "complete_reply", req_id: completeId!, matches: ["petal_length"], start: 3, end: 5 });
    kernel.say({ type: "inspect_reply", req_id: inspectId!, text: "f(x)" });
    expect(a.got.filter(({ type }) => asks.includes(type))).toEqual(empty);
    expect(b.got.filter(({ type }) => asks.includes(type))).toEqual([]);
  }
});

test("asking runs no cell", () => {
  const { session, a, kernel } = setup();
  session.apply(a, { type: "globals" });
  session.apply(a, { type: "complete", reqId: 1, code: "x", cursor: 1 });
  session.apply(a, { type: "inspect", reqId: 2, code: "x", cursor: 1 });
  expect(kernel.got.map(({ type }) => type)).toEqual(["globals", "complete", "inspect"]);
  expect(a.got).toEqual([]);
});

test("complete and inspect ask the kernel, and only the client that asked gets the answer", () => {
  const { session, a, b, kernel } = setup();
  session.apply(a, { type: "complete", reqId: 7, code: "df.pe", cursor: 5 });
  expect(kernel.got).toEqual([{ type: "complete", req_id: expect.any(String), code: "df.pe", cursor: 5 }]);
  expect(a.got).toEqual([]);
  kernel.say({ type: "complete_reply", req_id: kernel.asked("complete")[0]!, matches: ["petal_length"], start: 3, end: 5 });
  expect(a.got).toEqual([{ type: "complete", reqId: 7, matches: ["petal_length"], start: 3, end: 5 }]);
  expect(b.got).toEqual([]);

  a.clear();
  session.apply(a, { type: "inspect", reqId: 8, code: "f(1)", cursor: 1 });
  expect(kernel.got.at(-1)).toEqual({ type: "inspect", req_id: expect.any(String), code: "f(1)", cursor: 1 });
  expect(a.got).toEqual([]);
  kernel.say({ type: "inspect_reply", req_id: kernel.asked("inspect")[0]!, text: "f(x)" });
  expect(a.got).toEqual([{ type: "inspect", reqId: 8, text: "f(x)" }]);
  expect(b.got).toEqual([]);
});

test("two clients that use the same reqId each get their own answer", () => {
  const { session, a, b, kernel } = setup();
  session.apply(a, { type: "complete", reqId: 1, code: "df.pe", cursor: 5 });
  session.apply(b, { type: "complete", reqId: 1, code: "df.se", cursor: 5 });
  const [first, second] = kernel.asked("complete");
  expect(first).not.toBe(second);
  kernel.say({ type: "complete_reply", req_id: second!, matches: ["sepal"], start: 3, end: 5 });
  kernel.say({ type: "complete_reply", req_id: first!, matches: ["petal_length"], start: 3, end: 5 });
  expect(a.got).toEqual([{ type: "complete", reqId: 1, matches: ["petal_length"], start: 3, end: 5 }]);
  expect(b.got).toEqual([{ type: "complete", reqId: 1, matches: ["sepal"], start: 3, end: 5 }]);
});

test("while the kernel can't answer, the answer is empty at once", () => {
  for (const block of ["run", "exit"] as const) {
    const { session, a, kernel } = setup();
    if (block === "run") session.apply(a, { type: "run", cellIds: ["c1"] });
    else kernel.exit();
    a.clear();
    session.apply(a, { type: "complete", reqId: 3, code: "abc", cursor: 9 });
    session.apply(a, { type: "inspect", reqId: 4, code: "abc", cursor: 1 });
    session.apply(a, { type: "complete", reqId: 5, code: "abc", cursor: -2 });
    expect(a.got).toEqual([
      { type: "complete", reqId: 3, matches: [], start: 3, end: 3 },
      { type: "inspect", reqId: 4, text: null },
      { type: "complete", reqId: 5, matches: [], start: 0, end: 0 },
    ]);
    expect(kernel.asked("complete")).toEqual([]);
    expect(kernel.asked("inspect")).toEqual([]);
  }
});
