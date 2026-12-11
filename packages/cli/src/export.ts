// `nb export <file> --to html|md|py`: write a notebook to stdout as a report or a script.
//
// py is `exportPy` of the file, so it needs no server. Markdown stays as comments
// unless --no-markdown, as prose makes a script easier to follow.
//
// html and md are reports: prose, code and outputs. They join the notebook's session as
// one more client, so they show what a tab that joins now shows: each code cell's latest
// output from this server, as it is, while it runs or after its code was edited. A notebook
// that isn't open has no outputs here, so it isn't opened: that could need the network. Code
// cells with no run in this server, `skip` aside, are counted on stderr. A cell marked
// `hide` shows only its outputs, and --hide-code does that for every code cell. An output
// shows as the first of its types the format lists. Text too long for a message is read
// from its blob (#56). Stream text shows as a terminal leaves it: a progress bar keeps
// only its last frame, colour codes are dropped, and text left blank shows no block.
// Images are inline, as data URLs, so a report is one file. HTML outputs are inline too,
// as a report has no app page or token to keep them from, but the page runs no scripts.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { exportPy, parse } from "@nb/format";
import type { BlobHash, CellId, CellView, Output, OutputData } from "@nb/protocol";
import { cantOpen, errorText, openNotebook, ownLine, write } from "./run.ts";

export type ReportFormat = "html" | "md";

/** What a report shows of a notebook: its cells, and the outputs of each code cell's latest run. */
export interface Report {
  /** The notebook's path in its project. */
  readonly path: string;
  readonly cells: readonly CellView[];
  readonly outputs: ReadonlyMap<CellId, readonly Output[]>;
}

/** Write the notebook to stdout in the format `to`. Resolves to the exit code. */
export async function exportCommand(file: string, to: string | undefined, hideCode: boolean, noMarkdown: boolean): Promise<number> {
  if (to === undefined) throw new Error('"nb export" needs --to html, md or py. Run nb export <file> --to html|py|md.');
  if (to !== "html" && to !== "md" && to !== "py") throw new Error(`nb can't export to ${to}. Give --to html, md or py.`);
  if (hideCode && to === "py") throw new Error("--hide-code is for html and md. A script needs its code.");
  if (noMarkdown && to !== "py") throw new Error("--no-markdown is for py. Reports keep their prose.");
  if (to === "py") {
    const bytes = await readFile(file).catch((err: Error) => {
      throw cantOpen(file, err);
    });
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`${file} is not UTF-8 text, so it is not a notebook. Give the path of a .nb.py file.`);
    }
    await write(process.stdout, exportPy(parse(text), { keepMarkdown: !noMarkdown }));
    return 0;
  }
  const { session, snapshot } = await openNotebook(file, true);
  try {
    const outputs = new Map<CellId, Output[]>();
    for (let message = await session.next(); message.type !== "joined"; message = await session.next()) {
      if (message.type === "runStarted") outputs.set(message.cellId, []);
      if (message.type === "output") outputs.get(message.cellId)?.push(message.output);
    }
    const report = await renderReport({ path: snapshot.path, cells: snapshot.cells, outputs }, to, hideCode, (hash) => session.blob(hash));
    await write(process.stdout, report);
    // Not `skip` cells: `nb run` leaves them out, so its advice can't help.
    const notRun = snapshot.cells.filter((c) => c.kind === "code" && c.source.trim() !== "" && !c.attrs.some((a) => a.key === "skip") && !outputs.has(c.id)).length;
    if (notRun > 0) {
      const cells = notRun === 1 ? "1 code cell has" : `${notRun} code cells have`;
      console.error(ownLine(`${cells} not run in this server, so the report shows no output for them. Run "nb run ${file}" first to include them.`));
    }
    return 0;
  } finally {
    session.close();
  }
}

/** The report of a notebook. `blob` reads output data too long for a message. */
export async function renderReport(report: Report, to: ReportFormat, hideCode: boolean, blob: (hash: BlobHash) => Promise<Uint8Array>): Promise<string> {
  const format = FORMATS[to];
  const read = async (data: OutputData): Promise<string> => data.text ?? new TextDecoder().decode(await blob(data.blob));

  const show = async (output: Output): Promise<string | undefined> => {
    if (output.kind === "stream") {
      const text = asTerminal(output.text);
      return text.trim() === "" ? undefined : format.text(chomp(text));
    }
    if (output.kind === "error") return format.error(chomp(errorText(output)));
    const data = format.mimes.map((mime) => output.data.find((d) => d.mime === mime)).find((d) => d !== undefined);
    if (data === undefined) return undefined;
    if (data.mime === "text/plain") return format.text(chomp(await read(data)));
    if (data.mime === "text/html") return chomp(await read(data));
    const bytes = data.text === undefined ? await blob(data.blob) : new TextEncoder().encode(data.text);
    const plain = output.data.find((d) => d.mime === "text/plain");
    // Only a figure has no text/plain: the kernel adds it to every value it shows.
    return format.image(`data:${data.mime};base64,${Buffer.from(bytes).toString("base64")}`, plain === undefined ? "Figure" : await read(plain));
  };

  const sections: string[][] = [];
  for (const cell of report.cells) {
    const hidden = cell.attrs.some((a) => a.key === "hide");
    const parts: string[] = [];
    if (!hidden && (cell.kind === "md" || !hideCode) && cell.source.trim() !== "") {
      parts.push(cell.kind === "md" ? format.prose(chomp(cell.source)) : format.code(chomp(cell.source)));
    }
    for (const output of joinStreams(report.outputs.get(cell.id) ?? [])) {
      const part = await show(output);
      if (part !== undefined) parts.push(part);
    }
    if (parts.length > 0) sections.push(parts);
  }
  return format.page(basename(report.path), sections);
}

interface Format {
  /** The output data types it shows, best first. */
  readonly mimes: readonly string[];
  prose(markdown: string): string;
  code(source: string): string;
  text(text: string): string;
  error(text: string): string;
  image(src: string, alt: string): string;
  /** The whole report: one section per cell, of its parts in order. */
  page(title: string, sections: readonly (readonly string[])[]): string;
}

const STYLE = `:root { color-scheme: light dark; --bg: #ffffff; --fg: #000000; --bg-dim: #f2f2f2; --border: #9f9f9f; --err: #a60000; }
@media (prefers-color-scheme: dark) { :root { --bg: #000000; --fg: #ffffff; --bg-dim: #1e1e1e; --border: #646464; --err: #ff5f59; } }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.6 Inter, system-ui, sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 40px 20px; }
section + section { margin-top: 28px; }
section > * { margin: 12px 0 0; }
section > :first-child { margin-top: 0; }
h1 { font-size: 30px; }
h2 { font-size: 22px; }
h3 { font-size: 18px; }
pre { font: 13.5px/1.6 "JetBrains Mono", ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
pre.code { background: var(--bg-dim); padding: 12px 14px; border-radius: 4px; }
pre.error { color: var(--err); }
img { display: block; max-width: 100%; border: 1px solid var(--border); }`;

const FORMATS: Record<ReportFormat, Format> = {
  html: {
    mimes: ["text/html", "image/svg+xml", "image/png", "text/plain"],
    prose: (markdown) => Bun.markdown.html(markdown).trimEnd(),
    code: (source) => `<pre class="code"><code>${Bun.escapeHTML(source)}</code></pre>`,
    text: (text) => `<pre><samp>${Bun.escapeHTML(text)}</samp></pre>`,
    error: (text) => `<pre class="error"><samp>${Bun.escapeHTML(text)}</samp></pre>`,
    image: (src, alt) => `<img src="${src}" alt="${Bun.escapeHTML(alt)}">`,
    page: (title, sections) =>
      [
        "<!doctype html>\n<html>\n<head>\n<meta charset=\"utf-8\">",
        // Outputs are the notebook's own HTML, and some carry scripts.
        `<meta http-equiv="Content-Security-Policy" content="script-src 'none'">`,
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        `<title>${Bun.escapeHTML(title)}</title>\n<style>\n${STYLE}\n</style>\n</head>\n<body>\n<main>`,
        ...sections.map((parts) => `<section>\n${parts.join("\n")}\n</section>`),
        "</main>\n</body>\n</html>\n",
      ].join("\n"),
  },
  md: {
    mimes: ["image/svg+xml", "image/png", "text/plain"],
    prose: (markdown) => markdown,
    code: (source) => fence(source, "python"),
    text: (text) => fence(text, ""),
    error: (text) => fence(text, ""),
    image: (src, alt) => `![${alt.replace(/[\\[\]]/g, "\\$&").replace(/\s+/g, " ")}](${src})`,
    page: (_title, sections) => sections.flat().map((part) => `${part}\n`).join("\n"),
  },
};

/** A fenced code block. Its fence is longer than any run of backticks in the text, which could close it. */
function fence(text: string, info: string): string {
  const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${info}\n${text}\n${ticks}`;
}

function chomp(text: string): string {
  return text.replace(/\n+$/, "");
}

/** The outputs with each run of stream text as one, as a terminal would show it. */
function joinStreams(outputs: readonly Output[]): Output[] {
  const joined: Output[] = [];
  for (const output of outputs) {
    const last = joined.at(-1);
    if (output.kind === "stream" && last?.kind === "stream") joined[joined.length - 1] = { ...last, text: last.text + output.text };
    else joined.push(output);
  }
  return joined;
}

/** An ANSI CSI sequence, such as an SGR colour: ESC [, parameter bytes, intermediate bytes, a final byte. */
const CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;

/** Stream text as a terminal leaves it: each line from its last `\r`, a trailing one aside, and no CSI sequences. */
function asTerminal(text: string): string {
  return text
    .replace(CSI, "")
    .split("\n")
    .map((line) => {
      const kept = line.replace(/\r+$/, "");
      return kept.slice(kept.lastIndexOf("\r") + 1);
    })
    .join("\n");
}
