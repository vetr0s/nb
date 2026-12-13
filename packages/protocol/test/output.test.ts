// The rules for showing outputs as text, which the page, reports and `nb run` share.
import { expect, test } from "bun:test";
import { asTerminal, chomp, csvCut, errorText, joinStreams, type Output, type OutputData } from "../src/index.ts";

test("stream text shows as a terminal leaves it", () => {
  expect(asTerminal("progress\r50%\r100%\n")).toBe("100%\n");
  expect(asTerminal("a\r\nb\n")).toBe("a\nb\n");
  expect(asTerminal("\u001b[1;31mred\u001b[0m\n")).toBe("red\n");
  expect(asTerminal("100%\r    \r")).toBe("    ");
});

test("neighbouring streams are one, and other outputs part them", () => {
  const result: Output = { kind: "result", data: [{ mime: "text/plain", text: "1" }] };
  const joined = joinStreams([
    { kind: "stream", name: "stdout", text: "a" },
    { kind: "stream", name: "stderr", text: "b\n" },
    result,
    { kind: "stream", name: "stdout", text: "c\n" },
  ]);
  expect(joined).toEqual([{ kind: "stream", name: "stdout", text: "ab\n" }, result, { kind: "stream", name: "stdout", text: "c\n" }]);
});

test("an error shows its traceback, or its type and message", () => {
  const error = { kind: "error", ename: "ValueError", evalue: "no" } as const;
  expect(errorText({ ...error, traceback: ["Traceback:\n", "ValueError: no\n"] })).toBe("Traceback:\nValueError: no\n");
  expect(errorText({ ...error, traceback: [] })).toBe("ValueError: no\n");
});

test("a frame's shape, not its CSV's lines, says whether the kernel cut it", () => {
  const shape = (text: string): OutputData => ({ mime: "application/vnd.nb.shape", text });
  // Two levels of columns and a named index: 1,003 lines for 1,000 rows, all of them sent.
  const twoLevels: OutputData = { mime: "text/csv", text: ",a,a\n,x,y\ni,,\n" + Array.from({ length: 1000 }, (_, i) => `${i},${i},${i}\n`).join("") };
  expect(csvCut([twoLevels, shape("1000×2")])).toEqual({ rows: false, columns: false });
  expect(csvCut([twoLevels, shape("1001×2")])).toEqual({ rows: true, columns: false });
  expect(csvCut([twoLevels, shape("5×101")])).toEqual({ rows: false, columns: true });
  expect(csvCut([twoLevels])).toEqual({ rows: false, columns: false }); // a frame from before shapes were sent
});

test("chomp takes the newlines off the end only", () => {
  expect(chomp("\na\n\nb\n\n")).toBe("\na\n\nb");
});
