// What a code cell's latest run shows below the cell: printed text, values, images, tables
// and errors. HTML isn't shown, as it may run only in a sandboxed iframe.
// Their looks are in app.css.
import { useSignalEffect } from "@preact/signals";
import type { ComponentChildren, VNode } from "preact";
import { useEffect, useState } from "preact/hooks";
import { asTerminal, chomp, errorText, joinStreams, type CellId, type ClientOp, type InstallOffer, type Output, type OutputData } from "@nb/protocol";
import { PinButton, PinChip, type PinProps } from "./pin.tsx";
import type { Run, Store } from "./store.ts";
import { cellText, markdownOf, tableOf, type Table } from "./table.ts";
import { Button } from "./ui/button.tsx";

/** Reads an output's data, as a blob of its type. */
export type Read = (data: OutputData) => Promise<Blob>;

interface OutputsProps {
  readonly cellId: CellId;
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
  readonly read: Read;
}

export function Outputs({ cellId, store, send, read }: OutputsProps) {
  const [run, setRun] = useState<Run>();
  // This effect waits for the next frame, so a run that prints a lot isn't drawn again for each message.
  useSignalEffect(() => setRun(store.runs.value.get(cellId)));
  const outputs = shownOutputs(run?.outputs ?? []);
  if (run === undefined || outputs.length === 0) return null;
  const lastImage = outputs.findLastIndex(isImage); // the only one that a pin writes
  return (
    <div class="outputs">
      {outputs.map((output, i) => (
        <div key={`${run.seq} ${i}`} class="output">
          {output.kind === "stream" ? (
            <Printed text={output.text} />
          ) : output.kind === "error" ? (
            <Failure error={output} store={store} send={send} />
          ) : (
            <Value
              data={output.data}
              read={read}
              pin={isImage(output) && i !== lastImage ? null : { cellId, store, send, formats: pinFormats(output) }}
            />
          )}
        </div>
      ))}
    </div>
  );
}

/** A run's outputs, without those that show nothing. */
export function shownOutputs(outputs: readonly Output[]): Output[] {
  return joinStreams(outputs)
    .map((output) => (output.kind === "stream" ? { ...output, text: chomp(asTerminal(output.text)) } : output))
    .filter((output) => {
      if (output.kind === "error") return true;
      const shown = output.kind === "stream" ? output : shownData(output.data);
      return shown !== undefined && shown.text?.trim() !== "";
    });
}

/** The types that an output can show as, best first. */
const TYPES = ["text/csv", "image/svg+xml", "image/png", "text/plain"];

/** How the CSV of a frame starts that has only an index: with a line of one name. */
const NO_COLUMNS = /^("([^"]|"")*"|[^",\n]*)\n/;

/** The one of an output's types that the page shows. */
export function shownData(data: readonly OutputData[]): OutputData | undefined {
  return TYPES.flatMap((mime) => data.find((d) => d.mime === mime) ?? []).find((d) => d.mime !== "text/csv" || !NO_COLUMNS.test(d.text ?? ""));
}

function isImage(output: Output): boolean {
  return "data" in output && (shownData(output.data)?.mime.startsWith("image/") ?? false);
}

/** The extensions of the files that a table or an image can be pinned to, best first. */
function pinFormats({ kind, data }: Extract<Output, { readonly data: unknown }>): string[] {
  if (shownData(data)?.mime === "text/csv") return ["csv"];
  if (kind === "display") return ["svg", "png", "pdf"]; // a figure, which can be drawn as any of them
  return Object.entries({ svg: "image/svg+xml", png: "image/png" }).flatMap(([format, mime]) => (data.some((d) => d.mime === mime) ? format : []));
}

/** The last 1,000 lines of a text, and how many come before them. */
export function lastLines(text: string): { text: string; earlier: number } {
  const lines = text.split("\n");
  return { text: lines.slice(-1000).join("\n"), earlier: Math.max(0, lines.length - 1000) };
}

function Printed({ text }: { readonly text: string }) {
  const { text: shown, earlier } = lastLines(text);
  return (
    <>
      {earlier > 0 && (
        <p class="output-more">
          … {count(earlier)} earlier {earlier === 1 ? "line" : "lines"} · nb export shows them all
        </p>
      )}
      <pre class="output-text">{shown}</pre>
    </>
  );
}

function count(number: number): string {
  return number.toLocaleString("en");
}

interface ValueProps {
  readonly data: readonly OutputData[];
  readonly read: Read;
  /** Null for an image that a later one keeps from being pinned. */
  readonly pin: PinProps | null;
}

/** What shows a value. `pin` can change after its data is here. */
type Shown = (pin: PinProps | null) => VNode;

/** A value or a figure. It shows once its data is here. */
function Value({ data, read, pin }: ValueProps) {
  const [shown, setShown] = useState<Shown | null>(null);
  useEffect(() => {
    let gone = false;
    draw(data, read)
      .catch((err: Error): Shown => () => <p class="output-advice output-error">{err.message}</p>)
      .then((drawn) => {
        if (!gone) setShown(() => drawn);
      });
    return () => {
      gone = true;
    };
  }, [data, read]);
  return shown?.(pin) ?? null;
}

/** A CSV longer than a message is drawn from this much of it. */
const CSV_LIMIT = 256 * 1024;

async function draw(data: readonly OutputData[], read: Read): Promise<Shown> {
  const best = shownData(data)!;
  const blob = await read(best);
  if (best.mime === "text/plain") {
    const text = chomp(await blob.text());
    return () => <pre class="output-text">{text}</pre>;
  }
  if (best.mime === "text/csv") {
    const csv = await blob.slice(0, CSV_LIMIT).text();
    const cut = blob.size > CSV_LIMIT;
    const table = tableOf(csv, cut);
    const wide = table.header.length === 0; // even its header is longer than the limit
    if (wide || NO_COLUMNS.test(csv)) return draw(data.filter((d) => d !== best), read);
    return (pin) => <Frame table={table} cut={cut} read={() => read(best)} pin={pin} />;
  }
  const plain = data.find((d) => d.mime === "text/plain");
  const alt = plain === undefined ? "Figure" : await (await read(plain)).text();
  const src = await dataUrl(blob);
  return (pin) => <Picture src={src} alt={alt} data={data} read={read} pin={pin} />;
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

interface PictureProps extends ValueProps {
  readonly src: string;
  readonly alt: string;
}

function Picture({ src, alt, data, read, pin }: PictureProps) {
  const png = data.find((d) => d.mime === "image/png");
  const svg = data.find((d) => d.mime === "image/svg+xml");
  const best = (png ?? svg)!; // to copy, as other apps take a PNG
  return (
    <>
      <img class="output-image" src={src} alt={alt} />
      <Toolbar pin={pin}>
        <Tool label="copy" done="copied" run={() => copy(read(best), png?.mime ?? "text/plain")} />
        {png !== undefined && <Tool label="png" run={() => save(read(png), "figure.png")} />}
        {svg !== undefined && <Tool label="svg" run={() => save(read(svg), "figure.svg")} />}
      </Toolbar>
    </>
  );
}

interface FrameProps {
  readonly table: Table;
  /** Whether `table` is only the start of it. */
  readonly cut: boolean;
  /** Reads all of it. */
  readonly read: () => Promise<Blob>;
  readonly pin: PinProps | null;
}

/** A DataFrame. A long one shows only its first rows. */
function Frame({ table: { header, rows }, cut, read, pin }: FrameProps) {
  const all = !cut && rows.length <= 60;
  const markdown = async (): Promise<Blob> => new Blob([markdownOf(tableOf(await (await read()).text(), false))]);
  return (
    <>
      <div class="output-table">
        <table>
          <thead>
            <tr>
              {header.map((name) => (
                <th scope="col">{name}</th>
              ))}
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
            {!all && (
              <tr>
                <td class="output-more" colSpan={header.length}>
                  {cut ? "… more rows" : `… ${count(rows.length - 10)} more rows`}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Toolbar pin={pin}>
        <Tool label="copy csv" done="copied" run={() => copy(read(), "text/plain")} />
        <Tool label="copy md" done="copied" run={() => copy(markdown(), "text/plain")} />
        <Tool label="save" run={() => save(read(), "table.csv")} />
      </Toolbar>
    </>
  );
}

interface ToolbarProps {
  readonly pin: PinProps | null;
  readonly children: ComponentChildren;
}

function Toolbar({ pin, children }: ToolbarProps) {
  return (
    <div class="output-toolbar">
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
  // Both, as the clipboard's error doesn't say why the blob couldn't be read.
  await Promise.all([typed, navigator.clipboard.write([new ClipboardItem({ [type]: typed })])]);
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
      <Button variant="outline" disabled={state !== "failed"} onClick={() => send({ type: "install", package: offer.package })}>
        {labels[state]}
      </Button>
    </>
  );
}
