// What a code cell's latest run shows below the cell: printed text, values, images, tables,
// HTML and errors. HTML can hold scripts, so it runs only in a sandboxed iframe. The history
// view draws the outputs of earlier runs with `OutputList` too. Their looks are in app.css.
import { useSignalEffect } from "@preact/signals";
import type { ComponentChildren, VNode } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { chomp, CSV_BYTES, csvCut, csvPart, errorText, type CellId, type ClientOp, type InstallOffer, type Output, type OutputData, type Scrollback, type Span } from "@nb/protocol";
import { ColumnHead, ColumnMenu, useColumns, type TableCell } from "./columns.tsx";
import { PinButton, PinChip, type PinProps } from "./pin.tsx";
import { LINES, type Run, type RunOutput, type Store } from "./store.ts";
import { cellText, markdownOf, tableOf, type Table } from "./table.ts";
import { Button } from "./ui/button.tsx";

/** Reads an output's data, as a blob of its type. */
export type Read = (data: OutputData) => Promise<Blob>;

interface OutputsProps {
  readonly cellId: CellId;
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
  readonly read: Read;
  /** Opens the cell's history. */
  readonly compare: () => void;
}

export function Outputs({ cellId, store, send, read, compare }: OutputsProps) {
  const [run, setRun] = useState<Run>();
  // This effect waits for the next frame, so a run that prints a lot isn't drawn again for each message.
  useSignalEffect(() => setRun(store.runs.value.get(cellId)));
  const outputs = shownOutputs(run?.outputs ?? []);
  if (run === undefined || outputs.length === 0) return null;
  return (
    <div class="outputs" data-cell={cellId}>
      <OutputList key={run.seq} outputs={outputs} store={store} send={send} read={read} cell={{ id: cellId, compare, source: run.source }} />
    </div>
  );
}

interface OutputListProps {
  readonly outputs: readonly ShownOutput[];
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
  readonly read: Read;
  /** The cell whose latest run they are, which their toolbars pin and compare, and that run's code. Null in the history view. */
  readonly cell: { readonly id: CellId; readonly compare: () => void; readonly source: string } | null;
}

/** The outputs of one run. */
export function OutputList({ outputs, store, send, read, cell }: OutputListProps) {
  const id = cell?.id;
  // A run of any client replaces them, and focus in them would fall to the page.
  useLayoutEffect(
    () => () => {
      if (id === undefined || document.activeElement?.closest<HTMLElement>(".outputs")?.dataset.cell !== id) return;
      // The outputs were in view and the editor may be above the window, so scrolling to it would move the page.
      document.querySelector<HTMLElement>(`.cell-code[data-cell="${CSS.escape(id)}"] .cm-content`)?.focus({ preventScroll: true });
    },
    [],
  );
  const lastImage = outputs.findLastIndex(isImage); // the only one that a pin writes
  return outputs.map((output, i) => (
    <div key={i} class="output">
      {output.kind === "printed" ? (
        <Printed lines={output.lines} earlier={output.earlier} />
      ) : output.kind === "error" ? (
        <Failure error={output} store={store} send={send} />
      ) : (
        <Value
          data={output.data}
          read={read}
          store={store}
          pin={cell === null || (isImage(output) && i !== lastImage) ? null : { cellId: cell.id, store, send, formats: pinFormats(output) }}
          compare={cell?.compare}
          cell={cell === null ? null : { id: cell.id, source: cell.source, send }}
        />
      )}
    </div>
  ));
}

/** Printed text as the page shows it: its last lines, without empty ones at the end, and how many come before them. */
interface PrintedLines {
  readonly kind: "printed";
  readonly lines: readonly (readonly Span[])[];
  readonly earlier: number;
}

/** An output as the page shows it. */
export type ShownOutput = Exclude<RunOutput, { readonly kind: "printed" }> | PrintedLines;

/** A run's outputs, without those that show nothing. */
export function shownOutputs(outputs: readonly RunOutput[]): ShownOutput[] {
  return outputs
    .map((output) => (output.kind === "printed" ? lastLines(output.scrollback) : output))
    .filter((output) => {
      if (output.kind === "error") return true;
      if (output.kind === "printed") return output.earlier > 0 || output.lines.some((line) => line.some((span) => span.text.trim() !== ""));
      return shownData(output.data) !== undefined;
    });
}

/** The last lines that a terminal shows, without empty ones at the end. */
function lastLines({ lines, line, dropped }: Scrollback): PrintedLines {
  const all = [...lines, line];
  let end = all.length;
  while (end > 0 && all[end - 1]!.length === 0) end--;
  const start = Math.max(0, end - LINES);
  return { kind: "printed", lines: all.slice(start, end), earlier: dropped + start };
}

/** The types that an output can show as, best first. */
const TYPES = ["text/csv", "text/html", "image/svg+xml", "image/png", "text/plain"];

/** How the CSV of a frame starts that has only an index: with a line of one name. */
const NO_COLUMNS = /^("([^"]|"")*"|[^",\n]*)\n/;

/** The one of an output's types that the page shows: the best that isn't blank. */
export function shownData(data: readonly OutputData[]): OutputData | undefined {
  return TYPES.flatMap((mime) => data.find((d) => d.mime === mime) ?? []).find(
    (d) => d.text?.trim() !== "" && (d.mime !== "text/csv" || !NO_COLUMNS.test(d.text ?? "")),
  );
}

function isImage(output: ShownOutput): boolean {
  return "data" in output && (shownData(output.data)?.mime.startsWith("image/") ?? false);
}

/** The extensions of the files that a table or an image can be pinned to, best first. */
function pinFormats({ kind, data }: Extract<Output, { readonly data: unknown }>): string[] {
  if (shownData(data)?.mime === "text/csv") return ["csv"];
  if (kind === "display") return ["svg", "png", "pdf"]; // a figure, which can be drawn as any of them
  return Object.entries({ svg: "image/svg+xml", png: "image/png" }).flatMap(([format, mime]) => (data.some((d) => d.mime === mime) ? format : []));
}

function Printed({ lines, earlier }: Omit<PrintedLines, "kind">) {
  return (
    <>
      {earlier > 0 && (
        <p class="output-more">
          … {count(earlier)} earlier {earlier === 1 ? "line" : "lines"} · nb export shows them all
        </p>
      )}
      <pre class="output-text">{colored(lines)}</pre>
    </>
  );
}

/** The classes of the ANSI colours that DESIGN.md has a token for, by number. A bright colour shows as its base one. */
const ANSI_CLASSES = ["", "ansi-red", "ansi-green", "ansi-yellow", "ansi-blue", "ansi-magenta", "", ""];

/** Lines as text, with an element for each span in a colour the page shows. Plain text stays one string, as a node per line is slow to draw. */
function colored(lines: PrintedLines["lines"]): ComponentChildren[] {
  const children: ComponentChildren[] = [];
  let plain = "";
  for (const [i, line] of lines.entries()) {
    if (i > 0) plain += "\n";
    for (const { text, color } of line) {
      const name = ANSI_CLASSES[(color ?? 0) % 8];
      if (name === "") {
        plain += text;
        continue;
      }
      if (plain !== "") children.push(plain);
      children.push(<span class={name}>{text}</span>);
      plain = "";
    }
  }
  if (plain !== "") children.push(plain);
  return children;
}

function count(number: number): string {
  return number.toLocaleString("en");
}

interface ValueProps {
  readonly data: readonly OutputData[];
  readonly read: Read;
  readonly store: Store;
  /** Null for an image that a later one keeps from being pinned. */
  readonly pin: PinProps | null;
  /** Opens the history of its cell. */
  readonly compare: (() => void) | undefined;
  /** Whose latest run it is. Null in the history view. */
  readonly cell: TableCell | null;
}

/** What shows a value. `pin`, `compare` and `cell` can change after its data is here. */
type Shown = (pin: PinProps | null, compare: (() => void) | undefined, cell: TableCell | null, store: Store) => VNode;

/** A value or a figure. It shows once its data is here, and as its next type if its image won't load. */
function Value({ data, read, store, pin, compare, cell }: ValueProps) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [broken, setBroken] = useState<readonly OutputData[]>([]);
  useEffect(() => {
    let gone = false;
    draw(data.filter((d) => !broken.includes(d)), read, (image) => setBroken([...broken, image]))
      .catch((err: Error): Shown => () => <p class="output-advice output-error">{err.message}</p>)
      .then((drawn) => {
        if (!gone) setShown(() => drawn);
      });
    return () => {
      gone = true;
    };
  }, [data, read, broken]);
  return shown?.(pin, compare, cell, store) ?? null;
}

/** What shows the best of `data`. `broke` is told of an image that the browser can't draw. */
async function draw(data: readonly OutputData[], read: Read, broke: (image: OutputData) => void): Promise<Shown> {
  const best = shownData(data)!;
  const blob = await read(best);
  if (best.mime === "text/plain") {
    const text = chomp(await blob.text());
    return () => <pre class="output-text">{text}</pre>;
  }
  if (best.mime === "text/csv") {
    // Only an older kernel's CSV, or one whose header is that long, is longer than the kernel now keeps.
    const csv = await blob.slice(0, CSV_BYTES).text();
    const cut = blob.size > CSV_BYTES;
    const table = tableOf(csv, cut);
    if (table.header.length === 0 || NO_COLUMNS.test(csv)) return draw(data.filter((d) => d !== best), read, broke);
    const sent = csvCut(data);
    const part = csvPart(data);
    return (pin, compare, cell, store) => (
      <Frame table={table} cut={cut || sent.rows} wide={sent.columns} part={part} read={() => read(best)} store={store} pin={pin} compare={compare} cell={cell} />
    );
  }
  if (best.mime === "text/html") {
    const html = await blob.text();
    return () => <Html html={html} />;
  }
  const plain = data.find((d) => d.mime === "text/plain");
  const alt = plain === undefined ? "Figure" : await (await read(plain)).text();
  const src = await dataUrl(blob);
  // A figure has no other type, so its broken image stays, with its alt text and its tools.
  const failed = shownData(data.filter((d) => d !== best)) === undefined ? undefined : () => broke(best);
  return (pin, compare) => <Picture src={src} alt={alt} data={data} read={read} pin={pin} compare={compare} failed={failed} />;
}

/** HTML, in a page of its own that can't reach this one. */
function Html({ html }: { readonly html: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number>();
  const [focused, setFocused] = useState(false);
  // A page that leaves gives its name, as its message comes from no window. A new name starts a new frame.
  const [name, setName] = useState(() => crypto.randomUUID());
  const [gone, setGone] = useState(false);
  const unprompted = useRef(false); // whether the page is a restart of one that left with no click or key in it
  // A layout effect, so it listens before the frame's page can start. It hears no keys to forward to the
  // app's shortcuts, as the frame's scripts could send those too.
  useLayoutEffect(() => {
    const hear = ({ source, data }: MessageEvent<unknown>): void => {
      if (Array.isArray(data) && data[0] === name) return leave(data[1] === true);
      if (source !== frame.current?.contentWindow) return;
      if (typeof data === "number") setHeight(data);
      if (typeof data === "boolean") setFocused(data);
    };
    // A page that left by itself twice in a row would go on leaving, and each time load its scripts and the other page.
    const leave = (followed: boolean): void => {
      if (!followed && unprompted.current) return setGone(true);
      unprompted.current = !followed;
      setFocused(false);
      setName(crypto.randomUUID());
    };
    addEventListener("message", hear);
    // The page starts once the frame has a size, else a chart that fits itself at the start fits 0px.
    void frame.current!.offsetWidth;
    frame.current!.srcdoc = pageStart(name) + html;
    return () => removeEventListener("message", hear);
  }, [name, html]);
  if (gone) return <p class="output-advice">This output keeps loading another page in its place. Run its cell again to show it.</p>;
  // Never `allow-same-origin`: scripts in the HTML could then use the app, and the token's cookie with it.
  return (
    <iframe
      key={name}
      ref={frame}
      class={focused ? "output-html output-html-focused" : "output-html"}
      sandbox="allow-scripts"
      height={height}
      title="HTML output"
    />
  );
}

/**
 * What the page of the HTML output `name` starts with: a script that keeps it and its frames' pages in place and tells the
 * app when it leaves, as its name and whether a click or key led there, the app's look, and a script that tells the app the
 * page's height, as a number, and whether the keyboard's focus is on it, as a boolean.
 */
function pageStart(name: string): string {
  const tokens = getComputedStyle(document.documentElement);
  const [size, lineHeight, font] = ["--size-prose", "--line-height", "--font-ui"].map((token) => tokens.getPropertyValue(token));
  // Without a `base`, the page would get the app's, which names the project's folder. This one leads nowhere.
  return `<!doctype html>
<base href="http://nb.invalid/" data-name="${name}">
<script>{
  const later = setTimeout, app = parent, activation = navigator.userActivation, script = document.currentScript.outerHTML;
  const base = document.querySelector("base"), address = base.href, ownName = base.dataset.name;
  const start = (name) => '<!doctype html><base href="' + address + '" data-name="' + name + '">' + script;
  // A page that loads in place of this one, by a script or a link that the guard below can't stop, is undone by whoever
  // started this one. It says whether a click or key led to it, as a page that leaves by itself would do so forever.
  addEventListener("pagehide", ({ persisted }) => persisted || app.postMessage([ownName, activation.hasBeenActive], "*"));
  // A link to a part of the page works only with its real address as the base, and \`//\` addresses only without.
  // Any other link would load its page in place of the output, so it does nothing.
  addEventListener("click", (event) => {
    const link = event.composedPath()[0].closest?.(":any-link");
    const href = link?.getAttribute("href") ?? link?.getAttributeNS("http://www.w3.org/1999/xlink", "href");
    if (href === undefined) return;
    if (!href.startsWith("#")) return event.preventDefault();
    base.href = "about:srcdoc";
    later(() => base.href = address);
  }, true);
  // A frame's page has an origin of its own, so it can't be reached from here. It starts as this one does instead.
  const names = new WeakMap();
  new MutationObserver(() => {
    for (const frame of document.querySelectorAll("iframe[srcdoc]")) {
      if (!names.has(frame)) names.set(frame, String(Math.random()));
      const first = start(names.get(frame));
      if (!frame.srcdoc.startsWith(first)) frame.srcdoc = first + frame.srcdoc;
    }
  }).observe(document, { childList: true, subtree: true, attributeFilter: ["srcdoc"] });
  // So it says when it leaves, and as the app does, this page starts it again, unless it left by itself twice in a row.
  const unprompted = new WeakSet();
  addEventListener("message", ({ data }) => {
    const frame = Array.isArray(data) && [...document.querySelectorAll("iframe[srcdoc]")].find((frame) => names.get(frame) === data[0]);
    if (!frame || (!data[1] && unprompted.has(frame))) return;
    if (data[1]) unprompted.delete(frame);
    else unprompted.add(frame);
    frame.srcdoc = frame.srcdoc;
  });
  // A frame without scripts can't say so, but it leaves only by a link, so a later load shows its page again.
  const loaded = new WeakSet();
  document.addEventListener("load", ({ target }) => {
    if (!target.matches("iframe[srcdoc][sandbox]:not([sandbox~=allow-scripts i])")) return;
    if (loaded.delete(target)) target.srcdoc = target.srcdoc;
    else loaded.add(target);
  }, true);
}</script>
<meta name="color-scheme" content="light dark">
<style>body { margin: 0; font: ${size}/${lineHeight} ${font}; outline: none }</style>
<script>{
  // Taken now, as the output's own scripts can give these names to something else.
  const app = parent, later = setTimeout, nextFrame = requestAnimationFrame, styleOf = getComputedStyle, now = performance.now.bind(performance);
  const [frameWidth, frameHeight, eventOf] = ["innerWidth", "innerHeight", "event"].map((name) => Object.getOwnPropertyDescriptor(window, name).get);
  const page = document.documentElement;
  let told = -1, last = {}, resizing = false, shrank = false, widened = false, sized = frameHeight(), due, ignored = -Infinity;
  // Content can be as tall as a part of its frame, or taller by a margin, so following what the frame's own resizes do
  // to it, both would shrink or grow without end. Scripts' growth is still told, as a feed's row can come with a resize.
  const shrinking = () => shrank && !widened && eventOf()?.type === "resize";
  // \`cause\` is "fit" for what the frame's own resize does to the layout, "shrink" for what scripts do for one that shrank
  // the frame, "change" for what they do on their own, "end" for a transition's end, else unknown.
  const tell = (cause) => {
    if (document.readyState === "loading") return; // too early to tell
    if (page.offsetWidth === 0) return; // hidden, as under the history view, though \`innerWidth\` isn't 0
    const frame = frameHeight(), width = frameWidth(); // scrollbars don't change these
    const { body } = document;
    const { scrollWidth, scrollHeight, clientWidth, clientHeight } = page;
    const tall = scrollHeight > clientHeight;
    // Tab stops at a page that scrolls, so that keys can scroll it. Set only on a change, as the observer below sees each.
    if (!(tall || scrollWidth > clientWidth)) body.removeAttribute("tabindex");
    else if (body.tabIndex !== 0) body.tabIndex = 0;

    // With what sticks out of the page, and the sideways scrollbar.
    const height = Math.max(tall ? scrollHeight : page.offsetHeight, body.scrollHeight) + frame - clientHeight;
    // All it shows is out of the flow, such as a map that fills the frame, so the frame stays as tall as it is.
    if (height === 0 && [...body.querySelectorAll("*")].some((element) => /absolute|fixed/.test(styleOf(element).position))) return;
    // Seen first here, a resize of the frame alone can only have changed the layout.
    const fitted = cause === "fit" || (cause === "shrink" && height < last.height) || (cause === undefined && frame !== last.frame && width === last.width);
    const since = cause === "end" ? told : last.height;
    if (fitted && height !== told) ignored = now();
    else if (!fitted && height !== since && height !== told) app.postMessage(told = height, "*");
    last = { height, frame, width };
  };
  // A timer or frame that a handler of such a resize asks for runs for it too, as a chart's debounced redraw does. Not
  // those that it asks for in turn, as a loop that feeds the page rows can start there.
  for (const [name, cancel] of [["setTimeout", "clearTimeout"], ["requestAnimationFrame", "cancelAnimationFrame"]]) {
    const ask = window[name], drop = window[cancel], forWidth = new Set();
    // One that a change of width asks for is for the width, so its shrink is told. So is one that a later resize asks
    // for after it cancels that one, as a debounce does.
    window[cancel] = (id) => {
      if (forWidth.delete(id) && eventOf()?.type === "resize") widened = true;
      drop(id);
    };
    window[name] = (callback, ...rest) => {
      const width = widened && eventOf()?.type === "resize", shrink = shrinking();
      if (typeof callback !== "function" || !(width || shrink)) return ask(callback, ...rest);
      const id = ask((...given) => {
        forWidth.delete(id);
        try {
          return callback(...given);
        } finally {
          if (shrink) tell("shrink");
        }
      }, ...rest);
      if (width) forWidth.add(id);
      return id;
    };
  }
  const sizes = new ResizeObserver(() => tell());
  const watch = () => {
    due = undefined;
    // A page as tall as its frame doesn't grow with its content.
    for (const element of [page, ...document.body.children]) sizes.observe(element);
    tell();
  };
  addEventListener("DOMContentLoaded", () => {
    watch();
    // At once, so that a change the page makes isn't first seen once the frame's resize has mixed in.
    new MutationObserver(() => {
      tell(shrinking() ? "shrink" : "change");
      due ??= later(watch, 16);
    }).observe(page, { childList: true, subtree: true, attributes: true, characterData: true });
  });
  // One that changes the frame's height alone is its own. One that a script sends, or that shows the frame again after
  // the history view hid it, changes neither.
  addEventListener("resize", () => {
    const frame = frameHeight();
    widened = frameWidth() !== last.width;
    resizing = !widened && frame !== sized;
    shrank = resizing && frame < sized;
    sized = frame;
    nextFrame(() => (resizing = shrank = false));
    tell(resizing ? "fit" : "change");
  });
  // A transition steps before a resize in the same frame, so any step can be taken for the resize's doing. Its last
  // whole pixel can come frames before its end, so the end tells it if the frame ignored a height since it started.
  for (const event of ["transitionend", "animationend"]) {
    addEventListener(event, ({ timeStamp, elapsedTime }) => ignored >= timeStamp - elapsedTime * 1000 && tell("end"), true);
  }
  // Out of view, Chrome observes no sizes, and knows the right one only after this.
  addEventListener("load", () => later(tell));
  for (const event of ["focusin", "focusout"]) {
    addEventListener(event, () => app.postMessage(event === "focusin" && document.body.matches(":focus-visible"), "*"));
  }
}</script>`;
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

interface PictureProps extends Omit<ValueProps, "cell" | "store"> {
  readonly src: string;
  readonly alt: string;
  /** Called if the image won't load. */
  readonly failed: (() => void) | undefined;
}

function Picture({ src, alt, data, read, pin, compare, failed }: PictureProps) {
  const png = data.find((d) => d.mime === "image/png");
  const svg = data.find((d) => d.mime === "image/svg+xml");
  const best = (png ?? svg)!; // to copy, as other apps take a PNG
  return (
    <>
      <img class="output-image" src={src} alt={alt} onError={failed} />
      <Toolbar pin={pin} compare={compare}>
        <Tool label="copy" done="copied" run={() => copy(read(best), png?.mime ?? "text/plain")} />
        {png !== undefined && <Tool label="png" run={() => save(read(png), "figure.png")} />}
        {svg !== undefined && <Tool label="svg" run={() => save(read(svg), "figure.svg")} />}
      </Toolbar>
    </>
  );
}

interface FrameProps {
  readonly table: Table;
  /** Whether `table` has only the first of its rows. */
  readonly cut: boolean;
  /** Whether `table` has only the first of its columns. */
  readonly wide: boolean;
  /** What of the frame the kernel sent, as "1,000 of 5,000 rows", if not all of it. */
  readonly part: string | undefined;
  /** Reads all that the kernel sent. */
  readonly read: () => Promise<Blob>;
  readonly store: Store;
  readonly pin: PinProps | null;
  readonly compare: (() => void) | undefined;
  readonly cell: TableCell | null;
}

/** A DataFrame. A long one shows only its first rows. Below a cell, a column's name opens its menu, unless the frame has an index of its own. */
function Frame({ table, cut, wide, part, read, store, pin, compare, cell }: FrameProps) {
  const { header, rows } = table;
  const all = !cut && rows.length <= 60;
  const hidden = [all ? "" : cut ? "more rows" : `${count(rows.length - 10)} more rows`, wide ? "more columns" : ""].filter((part) => part !== "");
  const markdown = async (): Promise<Blob> => new Blob([markdownOf(tableOf(await (await read()).text(), false))]);
  const columns = useColumns(cell, table);
  const tell = (done: string): void => {
    store.notice.value = part === undefined ? null : `${done} only the first ${part}. A .csv pin writes all of it.`;
  };
  return (
    <>
      <div class="output-table">
        <table>
          <thead>
            <tr>
              {header.map((name, at) => (columns === null ? <th scope="col">{name}</th> : <ColumnHead columns={columns} at={at} />))}
            </tr>
          </thead>
          <tbody>
            {(all ? rows : rows.slice(0, 10)).map((row) => (
              <tr>
                {row.map((value) => (
                  <td>{cellText(value)}</td>
                ))}
              </tr>
            ))}
            {hidden.length > 0 && (
              <tr>
                <td class="output-more" colSpan={header.length}>
                  {`… ${hidden.join(" and ")}${cut || wide ? " · a .csv pin writes them all" : ""}`}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {columns?.menu != null && <ColumnMenu key={columns.menu.at} columns={columns} menu={columns.menu} />}
      <Toolbar pin={pin} compare={compare}>
        <Tool label="copy csv" done="copied" run={() => copy(read(), "text/plain").then(() => tell("Copied"))} />
        <Tool label="copy md" done="copied" run={() => copy(markdown(), "text/plain").then(() => tell("Copied"))} />
        <Tool label="save" run={() => save(read(), "table.csv").then(() => tell("Saved"))} />
      </Toolbar>
    </>
  );
}

interface ToolbarProps {
  readonly pin: PinProps | null;
  readonly compare: (() => void) | undefined;
  readonly children: ComponentChildren;
}

function Toolbar({ pin, compare, children }: ToolbarProps) {
  return (
    <div class={compare === undefined ? "output-toolbar" : "output-toolbar output-toolbar-compare"}>
      {compare !== undefined && (
        <Button variant="quiet" onClick={compare}>
          compare
        </Button>
      )}
      {pin !== null && <PinChip {...pin} />}
      {children}
      {pin !== null && <PinButton {...pin} />}
    </div>
  );
}

interface ToolProps {
  readonly label: string;
  /** What the button reads for 2 s after it worked. */
  readonly done?: string;
  readonly run: () => Promise<void>;
}

/** A button of a toolbar. Why it failed shows below the row. */
function Tool({ label, done = label, run }: ToolProps) {
  const [worked, setWorked] = useState(0); // how many times, until 2 s after the last one
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    if (worked === 0) return;
    const timer = setTimeout(() => setWorked(0), 2000);
    return () => clearTimeout(timer);
  }, [worked]);

  async function press(): Promise<void> {
    try {
      await run();
      setWorked((times) => times + 1);
      setFailure(null);
    } catch (err) {
      setFailure((err as Error).message);
    }
  }

  return (
    <>
      <Button variant="quiet" onClick={press}>
        {worked > 0 ? done : label}
      </Button>
      {failure !== null && <p class="output-error">{failure}</p>}
    </>
  );
}

/** Copies a blob as `type`. Safari allows that only in a click's handler, so the clipboard gets a blob still on its way. */
async function copy(blob: Promise<Blob>, type: string): Promise<void> {
  const typed = blob.then((b) => b.slice(0, b.size, type));
  const written = navigator.clipboard.write([new ClipboardItem({ [type]: typed })]).catch(() => {
    throw new Error("The browser refused to copy. Click the page, then try again.");
  });
  // Both, so a blob that can't be read says why, as its read fails before the write does.
  await Promise.all([typed, written]);
}

async function save(blob: Promise<Blob>, name: string): Promise<void> {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(await blob);
  link.download = name;
  link.click();
  URL.revokeObjectURL(link.href);
}

interface FailureProps {
  readonly error: Extract<Output, { kind: "error" }>;
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
}

function Failure({ error, store, send }: FailureProps) {
  return (
    <>
      <pre class="output-text output-error">{chomp(errorText(error))}</pre>
      {error.hint !== undefined && <p class="output-advice">{error.hint}</p>}
      {error.install !== undefined && <Offer offer={error.install} store={store} send={send} />}
    </>
  );
}

interface OfferProps {
  readonly offer: InstallOffer;
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
}

function Offer({ offer, store, send }: OfferProps) {
  const install = store.installs.value.get(offer.package);
  const labels = { installing: `Installing ${offer.package}…`, installed: `Installed ${offer.package}`, failed: `Install ${offer.package}` };
  const state = install?.state ?? "failed"; // one that failed can be tried again, as one that never started
  return (
    <>
      <p class="output-advice">{(install ?? offer).message}</p>
      <Button variant="outline" disabled={state !== "failed"} onClick={() => send({ type: "install", package: offer.package, restart: offer.restart })}>
        {labels[state]}
      </Button>
    </>
  );
}
