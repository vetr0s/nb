// The rules for showing outputs as text, which the page, reports and `nb run` share.
import { expect, test } from "bun:test";
import { asTerminal, chomp, csvCut, errorText, joinStreams, Terminal, type Output, type OutputData, type Span } from "../src/index.ts";

test("stream text shows as a terminal leaves it", () => {
  expect(asTerminal("progress\r50%\r100%\n")).toBe("100%\n");
  expect(asTerminal("a\r\nb\n")).toBe("a\nb\n");
  expect(asTerminal("\u001b[1;31mred\u001b[0m\n")).toBe("red\n");
  expect(asTerminal("100%\r    \r")).toBe("    ");
  expect(asTerminal("a\r\u001b[2K\nb\u001bc\u001b(B\n")).toBe("a\nb\u001bc\u001b(B\n"); // an escape that starts no CSI sequence is text
});

/** A terminal's lines, the one being written last, as `[text, color]` pairs. */
function shown(terminal: Terminal): [string, number | null][][] {
  return [...terminal.lines, terminal.line].map((line) => line.map(({ text, color }: Span) => [text, color]));
}

test("a terminal keeps the colour each SGR sequence sets", () => {
  const terminal = new Terminal();
  terminal.write("\u001b[31mred\u001b[0m plain \u001b[1;92mbright\u001b[39m \u001b[38;5;4mblue\u001b[38;2;31;32;33mrgb\n");
  terminal.write("\u001b[33my\u001b[48;5;34mstill\u001b[38;5;200m pink\u001b[mx\u001b[34m\nkept\r\u001b[35m");
  expect(shown(terminal)).toEqual([
    [["red", 1], [" plain ", null], ["bright", 10], [" ", null], ["blue", 4], ["rgb", null]],
    [["ystill", 3], [" pinkx", null]],
    [["kept", 4]],
  ]);
  terminal.write("next");
  expect(shown(terminal).at(-1)).toEqual([["next", 5]]);
});

test("a terminal fed in pieces shows what it shows fed at once", () => {
  const text = "a\u001b[31mb\r\u001b[1;32mc\r\nd\u001b[38;5;3me\u001b[0m\n\r\rf\u001b[\n\u001bg\u001b[3";
  const whole = new Terminal();
  whole.write(text);
  // `\u001b[` before a newline starts no sequence. One unfinished at the end waits for the next piece.
  expect(shown(whole)).toEqual([[["c", 2]], [["d", 2], ["e", 3]], [["f\u001b[", null]], [["\u001bg", null]]]);
  for (let i = 0; i <= text.length; i++) {
    for (let j = i; j <= text.length; j++) {
      const pieces = new Terminal();
      for (const piece of [text.slice(0, i), text.slice(i, j), text.slice(j)]) pieces.write(piece);
      expect({ i, j, shown: shown(pieces) }).toEqual({ i, j, shown: shown(whole) });
    }
  }
});

test("a terminal drops its oldest lines past the number it keeps", () => {
  const terminal = new Terminal(3);
  for (let n = 1; n <= 10; n++) terminal.write(`${n}\n`);
  terminal.write("11");
  expect(terminal.dropped + terminal.lines.length).toBe(10);
  expect(terminal.lines.length).toBeGreaterThanOrEqual(3);
  expect(terminal.lines.length).toBeLessThan(6);
  expect(shown(terminal).slice(-4)).toEqual([[["8", null]], [["9", null]], [["10", null]], [["11", null]]]);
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
