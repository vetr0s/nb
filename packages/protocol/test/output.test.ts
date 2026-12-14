// The rules for showing outputs as text, which the page, reports and `nb run` share.
import { expect, test } from "bun:test";
import { asTerminal, chomp, CSV_KEPT, csvCut, csvPart, errorText, FRAME_SHAPE, joinStreams, Scrollback, type Output, type OutputData, type Span } from "../src/index.ts";

test("stream text shows as a terminal leaves it", () => {
  expect(asTerminal("progress\r50%\r100%\n")).toBe("100%\n");
  expect(asTerminal("a\r\nb\n")).toBe("a\nb\n");
  expect(asTerminal("\u001b[1;31mred\u001b[0m\n")).toBe("red\n");
  expect(asTerminal("100%\r    \r")).toBe("    ");
  expect(asTerminal("a\r\u001b[2K\nb\u001bc\u001b(B\n")).toBe("a\nb\u001bc\u001b(B\n"); // an escape that starts no CSI sequence is text
  expect(asTerminal("\u001b[32mok\u001b[0m\n\n\n")).toBe("ok\n\n\n");
});

test("10 MB of stream text shows as a terminal leaves it in under 1 s", () => {
  const text = "x\n".repeat(5_000_000);
  const started = performance.now();
  const shown = asTerminal(text);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(shown === text).toBe(true); // not `toBe`, which would print 10 MB on a failure
});

/** A scrollback's lines, the one being written last, as `[text, color]` pairs. */
function shown(scrollback: Scrollback): [string, number | null][][] {
  return [...scrollback.lines, scrollback.line].map((line) => line.map(({ text, color }: Span) => [text, color]));
}

test("a terminal keeps the colour each SGR sequence sets", () => {
  const terminal = new Scrollback(Infinity);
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
  const text = "a\u001b[31mb\r\u001b[1;32mc\r\nd\u001b[38;5;3me\u001b[0m\n\r\rf\u001b[\n\n\u001bg\u001b[3";
  const whole = new Scrollback(Infinity);
  whole.write(text);
  // `\u001b[` before a newline starts no sequence. One unfinished at the end waits for the next piece.
  expect(shown(whole)).toEqual([[["c", 2]], [["d", 2], ["e", 3]], [["f\u001b[", null]], [], [["\u001bg", null]]]);
  for (let i = 0; i <= text.length; i++) {
    for (let j = i; j <= text.length; j++) {
      const pieces = new Scrollback(Infinity);
      for (const piece of [text.slice(0, i), text.slice(i, j), text.slice(j)]) pieces.write(piece);
      expect({ i, j, shown: shown(pieces) }).toEqual({ i, j, shown: shown(whole) });
    }
  }
});

test("a scrollback drops its oldest lines past the number it keeps", () => {
  const scrollback = new Scrollback(3);
  for (let n = 1; n <= 10; n++) scrollback.write(`${n}\n`);
  scrollback.write("11");
  expect(scrollback.dropped + scrollback.lines.length).toBe(10);
  expect(scrollback.lines.length).toBeGreaterThanOrEqual(3);
  expect(scrollback.lines.length).toBeLessThan(6);
  expect(shown(scrollback).slice(-4)).toEqual([[["8", null]], [["9", null]], [["10", null]], [["11", null]]]);
});

test("a scrollback's empty lines push out no line until text follows them", () => {
  const scrollback = new Scrollback(3);
  scrollback.write("1\n2\n3\n");
  scrollback.write("\n".repeat(10));
  expect(shown(scrollback)).toEqual([[["1", null]], [["2", null]], [["3", null]], []]);
  expect(scrollback.dropped).toBe(0);
  scrollback.write("4");
  expect(scrollback.dropped + scrollback.lines.length).toBe(13);
  expect(scrollback.lines.length).toBeLessThan(6);
  expect(shown(scrollback).slice(-4)).toEqual([[], [], [], [["4", null]]]);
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

test("a frame whose CSV the kernel cut at 256 KiB says how many rows it kept", () => {
  const csv: OutputData = { mime: "text/csv", text: "a\n0\n" };
  const shape: OutputData = { mime: FRAME_SHAPE, text: "500×3" };
  expect(csvCut([csv, shape, { mime: CSV_KEPT, text: "37" }])).toEqual({ rows: true, columns: false });
  expect(csvCut([{ mime: "text/csv", text: "a\n" }, { mime: FRAME_SHAPE, text: "1×1" }, { mime: CSV_KEPT, text: "0" }])).toEqual({ rows: true, columns: false });
  expect(csvPart([csv, shape, { mime: CSV_KEPT, text: "37" }])).toBe("the first 37 of 500 rows");
});

test("what a frame's CSV holds of it is said in counts", () => {
  const part = (shape: string, kept?: string): string | undefined =>
    csvPart([{ mime: "text/csv", text: "a\n0\n" }, { mime: FRAME_SHAPE, text: shape }, ...(kept === undefined ? [] : [{ mime: CSV_KEPT, text: kept }])]);
  expect(part("1000×100")).toBeUndefined();
  expect(part("2000×1")).toBe("the first 1,000 of 2,000 rows");
  expect(part("5×140")).toBe("the first 100 of 140 columns");
  expect(part("12345×101")).toBe("the first 1,000 of 12,345 rows and 100 of 101 columns");
  expect(part("5000×3", "1")).toBe("the first 1 of 5,000 rows");
  // A first row over 256 KiB leaves the header alone.
  expect(part("1×1", "0")).toBe("the header, not its 1 row");
  expect(part("5000×3", "0")).toBe("the header, not its 5,000 rows");
  expect(part("2×140", "0")).toBe("the header, not its 2 rows, and the first 100 of 140 columns");
  expect(part("0×3")).toBeUndefined();
  expect(csvPart([{ mime: "text/csv", text: "a\n0\n" }])).toBeUndefined();
});

test("chomp takes the newlines off the end only", () => {
  expect(chomp("\na\n\nb\n\n")).toBe("\na\n\nb");
});
