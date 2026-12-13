// Completion and help ask the kernel through ops, and take the answer to their own request. The scene checks the
// list, the keys and the help popover in an editor.
import { expect, test } from "bun:test";
import { CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { pythonLanguage } from "@codemirror/lang-python";
import { EditorState } from "@codemirror/state";
import type { ClientOp, CompleteOp, InspectOp } from "@nb/protocol";
import { askHelp, completionSource } from "../src/assist.ts";
import { applyBroadcast, createStore, type Store } from "../src/store.ts";

function setup(): { store: Store; sent: ClientOp[]; complete: (doc: string, explicit?: boolean, pos?: number) => Promise<CompletionResult | null> } {
  const store = createStore();
  const sent: ClientOp[] = [];
  const source = completionSource(store, (op) => sent.push(op));
  const complete = async (doc: string, explicit = false, pos = doc.length): Promise<CompletionResult | null> =>
    source(new CompletionContext(EditorState.create({ doc, extensions: pythonLanguage }), pos, explicit));
  return { store, sent, complete };
}

/** The labels CodeMirror lists once the text of an open `result` is `doc`, or null where it asks the source again. Its
 * fuzzy filter keeps every label that starts with the typed text, so these are `update`'s options as they come. */
function shown(result: CompletionResult, doc: string): string[] | null {
  const state = EditorState.create({ doc, extensions: pythonLanguage });
  const open = result.update?.(result, result.from, doc.length, new CompletionContext(state, doc.length, false)) ?? null;
  return open && open.options.map(({ label }) => label);
}

/** Whether the promise has settled once pending callbacks ran. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  await Bun.sleep(0);
  return done;
}

test("completion asks only after a dot, or when asked", async () => {
  const { sent, complete } = setup();
  expect(await complete("x = valu")).toBeNull();
  expect(sent).toEqual([]);
  void complete("x = valu", true);
  void complete("df.pe");
  void complete("x = df.");
  expect(sent).toEqual([
    { type: "complete", reqId: expect.any(Number), code: "x = valu", cursor: 8 },
    { type: "complete", reqId: expect.any(Number), code: "df.pe", cursor: 5 },
    { type: "complete", reqId: expect.any(Number), code: "x = df.", cursor: 7 },
  ]);
  expect(new Set(sent.map((op) => (op as CompleteOp).reqId)).size).toBe(3);
});

test("a dot in a comment or a string asks only when asked", async () => {
  const { sent, complete } = setup();
  for (const doc of ["# uses df.", "x = 1  # df.pe", '"uses df.', "'''\ndf.", 'f"uses df.', 'f"{x:.']) expect(await complete(doc)).toBeNull();
  expect(sent).toEqual([]);
  void complete('"df."', false, 4);
  void complete('f"{df.}"', false, 6);
  void complete("# uses df.", true);
  expect(sent.map((op) => (op as CompleteOp).code)).toEqual(['f"{df.}"', "# uses df."]);
});

test("offsets are UTF-16 units", async () => {
  const { store, sent, complete } = setup();
  const result = complete('"😀"; df.pe');
  expect(sent).toEqual([{ type: "complete", reqId: expect.any(Number), code: '"😀"; df.pe', cursor: 11 }]);
  const { reqId } = sent[0] as CompleteOp;
  applyBroadcast(store, { type: "complete", reqId, matches: ["petal_length"], start: 9, end: 11 });
  expect(await result).toMatchObject({ from: 9, to: 11 });
});

test("the answer to its own request becomes the options", async () => {
  const { store, sent, complete } = setup();
  const result = complete("df.pe");
  const { reqId } = sent[0] as CompleteOp;
  applyBroadcast(store, { type: "complete", reqId: reqId + 100, matches: ["other"], start: 0, end: 0 });
  expect(await settled(result)).toBe(false);
  applyBroadcast(store, { type: "complete", reqId, matches: ["petal_length", "petal_width"], start: 3, end: 5 });
  const answer = (await result)!;
  expect(answer).toMatchObject({ from: 3, to: 5 });
  expect(answer.options.map(({ label }) => label)).toEqual(["petal_length", "petal_width"]);
  expect(shown(answer, "df.pet")).toEqual(["petal_length", "petal_width"]);
  expect(shown(answer, "df.pe.")).toBeNull();
});

test("an open list narrows as the kernel would answer", async () => {
  const { store, sent, complete } = setup();
  const first = complete("df.");
  applyBroadcast(store, { type: "complete", reqId: (sent[0] as CompleteOp).reqId, matches: ["T", "abs", "to_csv"], start: 3, end: 3 });
  const answer = (await first)!;
  expect(shown(answer, "df.t")).toEqual(["to_csv"]);
  expect(shown(answer, "df.to_")).toEqual(["to_csv"]);
  expect(shown(answer, "df.s")).toEqual([]);

  // The kernel left private names out of that answer, so a leading `_` asks again.
  expect(shown(answer, "df._")).toBeNull();
  const again = complete("df._");
  expect(sent.slice(1)).toEqual([{ type: "complete", reqId: expect.any(Number), code: "df._", cursor: 4 }]);
  applyBroadcast(store, { type: "complete", reqId: (sent[1] as CompleteOp).reqId, matches: ["_data", "_mgr"], start: 3, end: 4 });
  const privates = (await again)!;
  expect(shown(privates, "df._")).toEqual(["_data", "_mgr"]);
  expect(shown(privates, "df._d")).toEqual(["_data"]);

  // An answer holds only names that start with its partial, so text that no longer does asks again.
  expect(shown(privates, "df.")).toBeNull();
  const narrow = complete("df.t", true);
  applyBroadcast(store, { type: "complete", reqId: (sent[2] as CompleteOp).reqId, matches: ["take", "to_csv"], start: 3, end: 4 });
  const ts = (await narrow)!;
  expect(shown(ts, "df.ta")).toEqual(["take"]);
  expect(shown(ts, "df.")).toBeNull();
  expect(shown(ts, "df.T")).toBeNull();
});

test("no matches show no list", async () => {
  const { store, sent, complete } = setup();
  const result = complete("df.zz");
  applyBroadcast(store, { type: "complete", reqId: (sent[0] as CompleteOp).reqId, matches: [], start: 5, end: 5 });
  expect(await result).toBeNull();
});

test("help asks at the caret and gives the kernel's text", async () => {
  const store = createStore();
  const sent: ClientOp[] = [];
  const send = (op: ClientOp): void => void sent.push(op);
  const first = askHelp(store, send, "df.groupby", 5);
  expect(sent).toEqual([{ type: "inspect", reqId: expect.any(Number), code: "df.groupby", cursor: 5 }]);
  const { reqId } = sent[0] as InspectOp;
  applyBroadcast(store, { type: "inspect", reqId, text: "f(x)\n\nDoc." });
  expect(await first).toBe("f(x)\n\nDoc.");

  const second = askHelp(store, send, "nope", 2);
  const next = (sent[1] as InspectOp).reqId;
  expect(next).not.toBe(reqId);
  applyBroadcast(store, { type: "inspect", reqId: next, text: null });
  expect(await second).toBe("No help for the name at the caret. Run the cell that defines it, then ask again once no cell is running.");
});
