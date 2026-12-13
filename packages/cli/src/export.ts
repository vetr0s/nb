// `nb export <file> --to html|md|typst|pdf|py`: write a notebook as a report or a script.
//
// py is `exportPy` of the file, so it needs no server. Markdown stays as comments
// unless --no-markdown, as prose makes a script easier to follow.
//
// html, md, typst and pdf are reports: prose, code and outputs. They join the notebook's session as
// one more client, so they show what a tab that joins now shows: each code cell's latest
// output from this server, as it is, while it runs or after its code was edited. A notebook
// that isn't open has no outputs here, so it isn't opened: that could need the network. Code
// cells with no run in this server, `skip` aside, are counted on stderr. A cell marked
// `hide` shows only its outputs, and --hide-code does that for every code cell. An output
// shows as the first of its types the format lists. Text too long for a message is read
// from its blob (#56). Stream text shows as a terminal leaves it: a progress bar keeps
// only its last frame, colour codes are dropped, and text left blank shows no block.
// html and md go to stdout. Their images are inline, as data URLs, so a report is one file. HTML
// outputs are inline too, as a report has no app page or token to keep them from, but the page
// runs no scripts. typst writes `<name>.typ` beside the notebook, as `typst compile` writes
// beside its input, and each image and frame's CSV in `<name>_files/` as `<n>.<ext>`, as
// nbconvert does, so no file of the user's is replaced. Typst can't draw HTML, so a frame is a
// table of its CSV, with a caption if the CSV holds only its first rows or columns. pdf writes
// all that and compiles it.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { exportPy, parse } from "@nb/format";
import { asTerminal, chomp, CSV_COLUMNS, CSV_ROWS, csvCut, errorText, FRAME_SHAPE, joinStreams, type BlobHash, type CellId, type CellView, type Output, type OutputData } from "@nb/protocol";
import { cantOpen, latestRuns, openNotebook, ownLine, write } from "./run.ts";
import { typstProse, typstString } from "./typst.ts";

export type ReportFormat = "html" | "md" | "typst";

/** What a report shows of a notebook: its cells, and the outputs of each code cell's latest run. */
export interface Report {
  /** The notebook's path in its project. */
  readonly path: string;
  readonly cells: readonly CellView[];
  readonly outputs: ReadonlyMap<CellId, readonly Output[]>;
}

/** Write the notebook in the format `to`. Resolves to the exit code. */
export async function exportCommand(file: string, to: string | undefined, hideCode: boolean, noMarkdown: boolean): Promise<number> {
  if (to === undefined) throw new Error('"nb export" needs --to html, md, typst, pdf or py. Run nb export <file> --to html|md|typst|pdf|py.');
  if (to !== "html" && to !== "md" && to !== "typst" && to !== "pdf" && to !== "py") throw new Error(`nb can't export to ${to}. Give --to html, md, typst, pdf or py.`);
  if (hideCode && to === "py") throw new Error("--hide-code is for reports. A script needs its code.");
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
  const typst = to === "pdf" ? Bun.which("typst") : null;
  if (to === "pdf" && typst === null) {
    throw new Error("--to pdf needs typst, which is not on the PATH. Install it (https://github.com/typst/typst#installation), then try again. --to typst writes the .typ file without it.");
  }
  const { session, snapshot } = await openNotebook(file, "readonly");
  try {
    const outputs = new Map([...(await latestRuns(session))].map(([id, run]) => [id, run.outputs]));
    const files = new Map<string, Uint8Array>();
    const report = await renderReport({ path: snapshot.path, cells: snapshot.cells, outputs }, to === "pdf" ? "typst" : to, hideCode, (hash) => session.blob(hash), files);
    if (to === "html" || to === "md") await write(process.stdout, report);
    else {
      const typ = join(dirname(file), `${stemOf(snapshot.path)}.typ`);
      if (files.size > 0) await checkFolder(join(dirname(file), filesFolder(snapshot.path)));
      for (const [name, bytes] of files) await writeTo(join(dirname(file), name), bytes);
      await writeTo(typ, report);
      if (typst !== null) {
        // Absolute, as typst reads a name like `-draft.typ` as a flag.
        const child = Bun.spawn([typst, "compile", resolve(typ)], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
        if ((await child.exited) !== 0) throw new Error(`typst could not compile ${typ}, for the errors above. Fix them in that file, then run typst compile on it.`);
      }
      await write(process.stdout, `${typst === null ? typ : typ.replace(/\.typ$/, ".pdf")}\n`);
    }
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

/** The name of a notebook without its `.nb.py` or `.py`. */
function stemOf(path: string): string {
  return basename(path).replace(/(\.nb)?\.py$/, "");
}

/** The folder of a typst report's images and tables, beside it. */
function filesFolder(path: string): string {
  return `${stemOf(path)}_files`;
}

/** Refuse a files folder that holds a name nb doesn't write there, as it may be the user's. Dotfiles such as Finder's are kept. */
async function checkFolder(folder: string): Promise<void> {
  const names = await readdir(folder).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw new Error(`${folder} could not be read (${err.message}). nb export puts the report's images and tables there. Move it, then try again.`);
  });
  const other = names.find((name) => !name.startsWith(".") && !/^\d+\.(csv|png|svg)$/.test(name));
  if (other !== undefined) throw new Error(`${folder} holds ${other}, which nb export didn't write, so the folder may be yours. Move ${other} out of it, then try again.`);
}

async function writeTo(path: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
    .then(() => writeFile(path, data))
    .catch((err: Error) => {
      throw new Error(`${path} could not be written (${err.message}). Check that its folder can be written to, then try again.`);
    });
}

/** The report of a notebook. `blob` reads output data too long for a message. A typst report names the images and tables it puts in `files`. */
export async function renderReport(
  report: Report,
  to: ReportFormat,
  hideCode: boolean,
  blob: (hash: BlobHash) => Promise<Uint8Array>,
  files = new Map<string, Uint8Array>(),
): Promise<string> {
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
    const save = (extension: string): string => {
      const name = `${filesFolder(report.path)}/${files.size + 1}.${extension}`;
      files.set(name, bytes);
      return name;
    };
    // Only a figure has no text/plain: the kernel adds it to every value it shows.
    return format.data(data.mime, bytes, plain === undefined ? "Figure" : await read(plain), save, cutNote(output.data));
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
  /** An image, or a table from CSV. `save` puts the bytes in a file beside the report and gives its name. `cut` says what a frame's CSV leaves out. */
  data(mime: string, bytes: Uint8Array, alt: string, save: (extension: string) => string, cut: string | undefined): string;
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
    data: (mime, bytes, alt) => `<img src="${dataUrl(mime, bytes)}" alt="${Bun.escapeHTML(alt)}">`,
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
    data: (mime, bytes, alt) => `![${alt.replace(/[\\[\]]/g, "\\$&").replace(/\s+/g, " ")}](${dataUrl(mime, bytes)})`,
    page: (_title, sections) => sections.flat().map((part) => `${part}\n`).join("\n"),
  },
  typst: {
    mimes: ["text/csv", "image/svg+xml", "image/png", "text/plain"],
    prose: typstProse,
    code: (source) => `#raw(${typstString(source)}, block: true, lang: "python")`,
    text: (text) => `#raw(${typstString(text)}, block: true)`,
    error: (text) => `#text(fill: rgb("#a60000"), raw(${typstString(text)}, block: true))`,
    data: (mime, _bytes, alt, save, cut) =>
      mime === "text/csv"
        ? `#csv-table(${typstString(save("csv"))})${cut === undefined ? "" : `\n#emph(${typstString(cut)})`}`
        : `#image(${typstString(save(mime === "image/png" ? "png" : "svg"))}, alt: ${typstString(alt)})`,
    page: (title, sections) => [typstSetup(title), ...sections.flat()].map((part) => `${part}\n`).join("\n"),
  },
};

/**
 * The start of a typst report: its title, code cells shaded as in the HTML report, and the table a frame's CSV makes.
 * A value with seven decimals or more shows six at most, as in the web's table.
 */
function typstSetup(title: string): string {
  return [
    `#set document(title: ${typstString(title)})`,
    '#show raw.where(block: true, lang: "python"): block.with(fill: luma(242), inset: 8pt, radius: 4pt, width: 100%)',
    String.raw`#let csv-cell(value) = if value.match(regex("^-?\\d{1,10}\\.\\d{7,}$")) == none { value } else { str(calc.round(float(value), digits: 6)) }`,
    "#let csv-table(path) = { let rows = csv(path); table(columns: rows.first().len(), table.header(..rows.first().map(strong)), ..rows.slice(1).flatten().map(csv-cell)) }",
  ].join("\n");
}

/** What a frame's CSV leaves out, as `The first 1,000 of 2,000 rows.`, or undefined if it holds all of it. */
function cutNote(data: readonly OutputData[]): string | undefined {
  const cut = csvCut(data);
  const [rows = 0, columns = 0] = data.find((d) => d.mime === FRAME_SHAPE)?.text?.split("×").map(Number) ?? [];
  const count = (n: number): string => n.toLocaleString("en");
  const parts = [cut.rows ? `${count(CSV_ROWS)} of ${count(rows)} rows` : "", cut.columns ? `${count(CSV_COLUMNS)} of ${count(columns)} columns` : ""].filter((part) => part !== "");
  return parts.length === 0 ? undefined : `The first ${parts.join(" and ")}.`;
}

function dataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

/** A fenced code block. Its fence is longer than any run of backticks in the text, which could close it. */
function fence(text: string, info: string): string {
  const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${info}\n${text}\n${ticks}`;
}
