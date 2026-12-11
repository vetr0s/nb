// The rules for showing outputs as text, which the page, reports and `nb run` share.
import { expect, test } from "bun:test";
import { asTerminal, chomp, errorText, joinStreams, type Output } from "../src/index.ts";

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

test("chomp takes the newlines off the end only", () => {
  expect(chomp("\na\n\nb\n\n")).toBe("\na\n\nb");
});
