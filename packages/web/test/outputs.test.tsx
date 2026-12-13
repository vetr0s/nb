// What of a run's outputs the page shows. The scenes check how that looks.
import { expect, test } from "bun:test";
import { PROTOCOL_VERSION, type Output, type OutputData } from "@nb/protocol";
import { shownData, shownOutputs } from "../src/outputs.tsx";
import { append, applyBroadcast, createStore, type RunOutput } from "../src/store.ts";

const stream = (name: "stdout" | "stderr", text: string): Output => ({ kind: "stream", name, text });

/** Outputs as the store keeps them. */
function kept(outputs: readonly Output[]): RunOutput[] {
  const kept: RunOutput[] = [];
  for (const output of outputs) append(kept, output);
  return kept;
}

/** Printed lines of text in no colour, as `shownOutputs` gives them. */
const printed = (lines: readonly string[], earlier = 0) => ({ kind: "printed" as const, lines: lines.map((text) => (text === "" ? [] : [{ text, color: null }])), earlier });

test("shown outputs leave out what shows nothing", () => {
  const value: Output = { kind: "result", data: [{ mime: "text/plain", text: "1" }] };
  const error: Output = { kind: "error", ename: "ValueError", evalue: "no", traceback: [] };
  expect(shownOutputs([])).toEqual([]);
  expect(shownOutputs(kept([
    stream("stdout", " \n"),
    stream("stderr", "\r 50%\r \r"),
    { kind: "display", data: [{ mime: "application/json", text: "1" }] },
    { kind: "display", data: [{ mime: "text/html", text: "\n" }] },
    { kind: "result", data: [] },
    { kind: "result", data: [{ mime: "text/plain", text: " " }] },
    stream("stdout", "\u001b[31m\n\n"),
  ]))).toEqual([]);

  const shown = shownOutputs(kept([stream("stdout", "a\n"), stream("stderr", "50%\r100%\n\n"), value, error]));
  expect(shown).toEqual([printed(["a", "100%"]), value, error]);
  expect(shown[1]).toBe(value); // a new object would load its data again
});

test("printed text shows in its colours", () => {
  const [shown] = shownOutputs(kept([stream("stdout", "\u001b[1;31mFAILED\u001b[0m 1 test\n\u001b[32m"), stream("stderr", "ok\n")]));
  expect(shown).toEqual({ kind: "printed", lines: [[{ text: "FAILED", color: 1 }, { text: " 1 test", color: null }], [{ text: "ok", color: 2 }]], earlier: 0 });
});

test("printed text keeps its last 1,000 lines", () => {
  const lines = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);
  expect(shownOutputs(kept([stream("stdout", lines(1, 1000).join("\n") + "\n\n")]))).toEqual([printed(lines(1, 1000))]);
  expect(shownOutputs(kept([stream("stdout", lines(1, 3000).join("\n") + "\n")]))).toEqual([printed(lines(2001, 3000), 2000)]);
  expect(shownOutputs(kept([stream("stdout", lines(1, 3000).join("\n") + "\n\n\n")]))).toEqual([printed(lines(2001, 3000), 2000)]);
  // Its last lines are blank, but the notice of those before them still shows.
  expect(shownOutputs(kept([stream("stdout", lines(1, 3000).join("\n") + "\n" + " \n".repeat(1000))]))).toEqual([printed(Array(1000).fill(" "), 3000)]);
  // Empty lines at the end push out no text, in one piece or many, but count once text follows them.
  expect(shownOutputs(kept([stream("stdout", lines(1, 3000).join("\n") + "\n".repeat(1500))]))).toEqual([printed(lines(2001, 3000), 2000)]);
  expect(shownOutputs(kept([stream("stdout", "done\n" + "\n".repeat(1999))]))).toEqual([printed(["done"])]);
  const blankEnd = [stream("stdout", lines(1, 1500).join("\n")), ...Array.from({ length: 2500 }, () => stream("stderr", "\n"))];
  expect(shownOutputs(kept(blankEnd))).toEqual([printed(lines(501, 1500), 500)]);
  expect(shownOutputs(kept([...blankEnd, stream("stdout", "x")]))).toEqual([printed([...Array<string>(999).fill(""), "x"], 3000)]);
});

test("10 MB printed in 100 pieces is shown in under 1 s", () => {
  const store = createStore();
  applyBroadcast(store, { type: "snapshot", protocol: PROTOCOL_VERSION, path: "demo.nb.py", version: 0, cells: [{ id: "c1", kind: "code", source: "train()\n", attrs: [] }] });
  applyBroadcast(store, { type: "runStarted", cellId: "c1", seq: 1, source: "train()\n" });
  const print = (text: string): void => applyBroadcast(store, { type: "output", cellId: "c1", seq: 1, output: { kind: "stream", name: "stderr", text } });
  // Log lines in colour, then a tqdm bar's frames. Each piece ends inside an SGR sequence, which the next one ends.
  const info = "\u001b[1;32mINFO\u001b[0m step done, loss=0.123456 acc=0.98765\n";
  const frames = Array.from({ length: 1000 }, (_, n) => n % 101).map((n) => `\r${String(n).padStart(3)}%|${"█".repeat(n / 10).padEnd(10)}| ${n}/100 [00:01<00:02, 50.00it/s]`);
  const piece = `${info.repeat(1000).slice(5)}${frames.join("")}\n${info.slice(0, 5)}`;
  expect(piece.length * 100).toBeGreaterThanOrEqual(10_000_000);
  print(info.slice(0, 5));
  const started = performance.now();
  let shown: unknown[] = [];
  for (let i = 0; i < 100; i++) {
    print(piece);
    shown = shownOutputs(store.runs.value.get("c1")?.outputs ?? []);
  }
  expect(performance.now() - started).toBeLessThan(1000);
  const line = [{ text: "INFO", color: 2 }, { text: " step done, loss=0.123456 acc=0.98765", color: null }];
  const bar = [{ text: frames.at(-1)!.slice(1), color: null }];
  expect(shown).toEqual([{ kind: "printed", lines: [...Array<unknown>(999).fill(line), bar], earlier: 100 * 1001 - 1000 }]);
  const [printedText] = store.runs.value.get("c1")?.outputs ?? [];
  expect(printedText?.kind === "printed" && printedText.scrollback.lines.length).toBeLessThan(2000); // not all 100,100 lines
});

test("an output shows as its best type", () => {
  const html: OutputData = { mime: "text/html", text: "<b>1</b>" };
  const csv: OutputData = { mime: "text/csv", text: ",a\n0,1\n" };
  const svg: OutputData = { mime: "image/svg+xml", text: "<svg/>" };
  const png: OutputData = { mime: "image/png", blob: "0".repeat(64) };
  const plain: OutputData = { mime: "text/plain", text: "1" };
  const order = [csv, html, svg, png, plain];
  for (const [i, better] of order.entries()) {
    expect(shownData([better])).toBe(better);
    for (const worse of order.slice(i + 1)) expect(shownData([worse, better])).toBe(better);
  }
  expect(shownData([])).toBeUndefined();

  const bigCsv: OutputData = { mime: "text/csv", blob: "0".repeat(64) };
  expect(shownData([html, bigCsv, plain])).toBe(bigCsv);
  for (const text of ['""\n', '""\n0\n1\n', "id\n7\n", '"a, ""b"""\n7\n']) {
    expect(shownData([html, { mime: "text/csv", text }, plain])).toBe(html);
    expect(shownData([{ mime: "text/csv", text }, plain])).toBe(plain);
  }
});

test("an output whose better type is empty shows as the next one", () => {
  const png: OutputData = { mime: "image/png", blob: "0".repeat(64) };
  const plain: OutputData = { mime: "text/plain", text: "<Picture 300x100>" };
  for (const empty of ["", " \n"]) {
    const svg: OutputData = { mime: "image/svg+xml", text: empty };
    expect(shownData([svg, png, plain])).toBe(png);
    expect(shownData([svg, plain])).toBe(plain);
    expect(shownData([{ mime: "text/html", text: empty }, { mime: "text/csv", text: empty }, plain])).toBe(plain);
    const value: Output = { kind: "result", data: [svg, plain] };
    expect(shownOutputs([value])).toEqual([value]);
  }
});
