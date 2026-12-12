// Pinning a table or a cell's last image to a file in the project: the chip that says whether the
// file is up to date, and the dialog that `pin…` opens. It only sends the op: the server writes the
// marker, and the cell's next run writes the file. Their looks are in app.css.
import { useComputed } from "@preact/signals";
import type { RefObject } from "preact";
import { useRef, useState } from "preact/hooks";
import { getAttr, markerLine, parseSize, withPin } from "@nb/format";
import type { CellAttr, CellId, ClientOp } from "@nb/protocol";
import type { Store } from "./store.ts";
import { Button } from "./ui/button.tsx";
import { Chip } from "./ui/chip.tsx";
import { Dialog } from "./ui/dialog.tsx";
import { Field } from "./ui/field.tsx";

export interface PinProps {
  readonly cellId: CellId;
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
  /** The extensions of the files that can hold the output, best first. */
  readonly formats: readonly string[];
}

const NONE: readonly CellAttr[] = [];

/** The attributes on a cell's marker. Typing in the cell doesn't draw what uses them again. */
function useAttrs(store: Store, cellId: CellId): readonly CellAttr[] {
  return useComputed(() => store.cells.value.find(({ id }) => id === cellId)?.attrs ?? NONE).value;
}

function extensionOf(path: string): string {
  return /[^/]\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
}

function withoutExtension(path: string): string {
  return path.replace(/(?<=[^/])\.[^./]+$/, "");
}

export function PinChip({ cellId, store, formats }: PinProps) {
  const path = getAttr({ attrs: useAttrs(store, cellId) }, "pin")?.value ?? "";
  const state = store.pins.value.get(cellId);
  // A cell can show an image and a table, and its pin is for one of them.
  const isForThis = (extensionOf(path) === "csv") === formats.includes("csv");
  if (path === "" || state === undefined || !isForThis) return null;
  return (
    <Chip status={state}>
      {path} · {state}
    </Chip>
  );
}

export function PinButton(props: PinProps) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button ref={button} variant="quiet" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        pin…
      </Button>
      {open && <PinDialog {...props} button={button} onClose={() => setOpen(false)} />}
    </>
  );
}

interface PinDialogProps extends PinProps {
  readonly button: RefObject<HTMLElement | null>;
  readonly onClose: () => void;
}

function PinDialog({ cellId, store, send, formats, button, onClose }: PinDialogProps) {
  const attrs = useAttrs(store, cellId);
  const title = useComputed(() => store.cells.value.find(({ id }) => id === cellId)?.title).value;
  const pinned = getAttr({ attrs }, "pin")?.value ?? null;
  const [path, setPath] = useState(() => pinned ?? firstPath(store, cellId, formats[0]!));
  const [sizeText, setSizeText] = useState(getAttr({ attrs }, "pin-size")?.value ?? "");
  const [every, setEvery] = useState(true);

  const isFigure = formats.includes("pdf"); // nothing else can be drawn as one, or at another size
  const size = isFigure && sizeText.trim() !== "" ? sizeText : null;
  const canPin = formats.includes(extensionOf(path)) && (size === null || parseSize(size) !== null);
  const enabled = every ? canPin : pinned !== null;
  const next = withPin(attrs, every && path !== "" ? path : null, size === null ? null : parseSize(size));
  const image = button.current?.closest(".output")?.querySelector("img");

  function act(): void {
    if (!enabled) return;
    send({ type: "pin", cellId, path: every ? path : null, size: every ? size : null });
    onClose();
  }

  return (
    <Dialog
      title="Pin output to a file"
      command={`writes: ${markerLine({ kind: "code", attrs: next, title })}`}
      under={button}
      onClose={onClose}
      actions={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="solid" disabled={!enabled} onClick={act}>
            {every ? "Pin" : "Unpin"}
          </Button>
        </>
      }
    >
      <Field label="Path in project" value={path} onInput={setPath} onEnter={act} />
      {formats.length > 1 && (
        <div class="pin-formats" role="group" aria-label="Format">
          {formats.map((format) => (
            <Button
              variant="outline"
              aria-pressed={format === extensionOf(path)}
              onClick={() => setPath(`${withoutExtension(path)}.${format}`)}
            >
              {format}
            </Button>
          ))}
        </div>
      )}
      {isFigure && (
        <div class="pin-size">
          <Field
            label="Size"
            value={sizeText}
            placeholder={image ? `${image.naturalWidth} × ${image.naturalHeight}` : undefined}
            onInput={setSizeText}
            onEnter={act}
          />
          px · 2× dpi
        </div>
      )}
      <label class="pin-every">
        <input type="checkbox" checked={every} onChange={(event) => setEvery(event.currentTarget.checked)} />
        Update on every run
      </label>
    </Dialog>
  );
}

/** Where a cell without a pin is pinned to, unless the user says otherwise: a name that no other cell's pin has. */
export function firstPath(store: Store, cellId: CellId, format: string): string {
  const code = store.cells.peek().filter(({ kind }) => kind === "code");
  // As the path of a URL, so that `./figures/cell-2.svg` is the same name. A URL keeps `//`, and the server's resolve doesn't.
  const pins = code.map((cell) => (getAttr(cell, "pin")?.value ?? "").replace(/\/+/g, "/"));
  const taken = new Set(pins.map((pin) => withoutExtension(new URL(`file:///${pin}`).pathname)));
  const name = `${format === "csv" ? "tables" : "figures"}/cell-`;
  let number = code.findIndex(({ id }) => id === cellId) + 1;
  while (taken.has(`/${name}${number}`)) number++;
  return `${name}${number}.${format}`;
}
