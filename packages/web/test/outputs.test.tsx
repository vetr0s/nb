// What of a run's outputs the page shows. The scenes check how that looks.
import { expect, test } from "bun:test";
import type { Output, OutputData } from "@nb/protocol";
import { lastLines, shownData, shownOutputs } from "../src/outputs.tsx";

const stream = (name: "stdout" | "stderr", text: string): Output => ({ kind: "stream", name, text });

test("shown outputs leave out what shows nothing", () => {
  const value: Output = { kind: "result", data: [{ mime: "text/plain", text: "1" }] };
  const error: Output = { kind: "error", ename: "ValueError", evalue: "no", traceback: [] };
  expect(shownOutputs([])).toEqual([]);
  expect(shownOutputs([
    stream("stdout", " \n"),
    stream("stderr", "\r 50%\r \r"),
    { kind: "display", data: [{ mime: "application/json", text: "1" }] },
    { kind: "display", data: [{ mime: "text/html", text: "\n" }] },
    { kind: "result", data: [] },
    { kind: "result", data: [{ mime: "text/plain", text: " " }] },
  ])).toEqual([]);

  const shown = shownOutputs([stream("stdout", "a\n"), stream("stderr", "50%\r100%\n\n"), value, error]);
  expect(shown).toEqual([stream("stdout", "a\n100%"), value, error]);
  expect(shown[1]).toBe(value); // a new object would load its data again
});

test("printed text keeps its last 1,000 lines", () => {
  const lines = (count: number): string => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n");
  expect(lastLines(lines(1000))).toEqual({ text: lines(1000), earlier: 0 });
  const { text, earlier } = lastLines(lines(3000));
  expect(earlier).toBe(2000);
  expect(text).toStartWith("line 2001\n");
  expect(text).toEndWith("\nline 3000");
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
