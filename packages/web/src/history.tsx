// The history view of a code cell, as in v2History: the kept runs of the cell and of the versions it was edited from.
// It shows the selected version beside the last one, with the source diff between the two, and ← and → step through
// them. Restoring puts the selected version's code back in the cell and runs nothing. The view asks the server once,
// as it opens, so a run that finishes meanwhile doesn't change it. Its looks are in app.css.
import type { RefObject } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { CellId, ClientOp, Version } from "@nb/protocol";
import { OutputList, shownOutputs, type Read } from "./outputs.tsx";
import { append, type RunOutput, type Store } from "./store.ts";
import { Button } from "./ui/button.tsx";

interface HistoryProps {
  readonly cellId: CellId;
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
  readonly read: Read;
  readonly onClose: () => void;
}

export function History({ cellId, store, send, read, onClose }: HistoryProps) {
  const root = useRef<HTMLElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const answer = store.history.value;
  const versions = answer?.cellId === cellId ? answer.versions : null;
  const [picked, setPicked] = useState<number | null>(null);
  const selected = picked ?? Math.max(0, (versions?.length ?? 0) - 2);
  const cell = store.cells.value.find(({ id }) => id === cellId);

  useLayoutEffect(() => {
    const button = strip.current?.children[selected];
    (button instanceof HTMLElement ? button : root.current)?.focus();
  }, [versions]);

  function step(event: KeyboardEvent): void {
    if (event.key === "Escape") return onClose();
    const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    const inPane = event.target instanceof Element && event.target.closest(".history-pane") !== null;
    if (by === undefined || inPane || event.altKey || event.metaKey || event.ctrlKey || versions === null) return;
    const next = selected + by;
    if (next < 0 || next >= versions.length) return;
    event.preventDefault();
    setPicked(next);
    (strip.current?.children[next] as HTMLElement | undefined)?.focus();
  }

  const count = versions === null ? null : `${versions.length} ${versions.length === 1 ? "version" : "versions"}`;
  return (
    <section ref={root} class="history" tabIndex={-1} aria-busy={versions === null ? "true" : "false"} onKeyDown={step}>
      <div class="history-head">
        <h2>Output history</h2>
        <code>{cell?.source.split("\n").find((line) => line.trim() !== "")}</code>
        {count !== null && <span class="history-count">{count}</span>}
      </div>
      {versions?.length === 0 && <p>No output of this cell is kept. Run it to keep one.</p>}
      {versions !== null && versions.length > 0 && (
        <Compare
          versions={versions}
          selected={selected}
          strip={strip}
          onSelect={setPicked}
          restorable={(source) => cell === undefined || withoutFinalNewline(source) !== withoutFinalNewline(cell.source)}
          onRestore={(source) => {
            send({ type: "edit", cellId, source, version: store.version.value });
            onClose();
          }}
          store={store}
          send={send}
          read={read}
        />
      )}
    </section>
  );
}

interface CompareProps {
  readonly versions: readonly Version[];
  readonly selected: number;
  readonly strip: RefObject<HTMLDivElement | null>;
  readonly onSelect: (index: number) => void;
  /** Whether restoring this code would change the cell. */
  readonly restorable: (source: string) => boolean;
  readonly onRestore: (source: string) => void;
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
  readonly read: Read;
}

/** The strip of versions, the two panes, the source diff and the restore button. */
function Compare({ versions, selected, strip, onSelect, restorable, onRestore, store, send, read }: CompareProps) {
  const now = Date.now();
  const last = versions.length - 1;
  const label = (i: number): string => `v${i + 1} · ${i === last ? "now" : versionTime(versions[i]!.at, now)}`;
  const chosen = versions[selected]!;
  const latest = versions[last]!;
  const pane = (i: number, version: Version, side: string) => {
    const kept: RunOutput[] = [];
    for (const output of version.outputs) append(kept, output);
    const outputs = shownOutputs(kept);
    return (
      <div class="history-side">
        <h3 class={`history-label history-label-${side}`}>{label(i)}</h3>
        <div class="history-pane">
          {outputs.length === 0 ? (
            <p class="history-none">no output</p>
          ) : (
            <OutputList key={version.seq} outputs={outputs} store={store} send={send} read={read} cell={null} />
          )}
        </div>
      </div>
    );
  };
  const unknown = [selected, last].find((i) => versions[i]!.source === null);
  return (
    <>
      <div ref={strip} class="history-strip" role="group" aria-label="Versions">
        {versions.map((version, i) => (
          <Button key={version.seq} variant="outline" aria-pressed={i === selected} onClick={() => onSelect(i)}>
            {label(i)}
          </Button>
        ))}
      </div>
      <div class="history-panes">
        {pane(selected, chosen, "selected")}
        {pane(last, latest, "last")}
      </div>
      <div class="history-diff">
        {unknown !== undefined ? (
          <p>v{unknown + 1} was run before nb kept the code it ran.</p>
        ) : (
          <>
            <p class="history-diff-title">
              source diff v{selected + 1} → v{last + 1}
            </p>
            {lineDiff(chosen.source ?? "", latest.source ?? "").map(({ mark, text }) => (
              <p class={`history-diff-line history-diff-${{ "-": "removed", "+": "added", " ": "same" }[mark]}`}>
                {mark} {text}
              </p>
            ))}
          </>
        )}
      </div>
      <div class="history-actions">
        <Button variant="solid" disabled={chosen.source === null || !restorable(chosen.source)} onClick={() => onRestore(chosen.source!)}>
          Restore v{selected + 1} code
        </Button>
        <span class="history-keys">←→ step · esc close</span>
      </div>
    </>
  );
}

function withoutFinalNewline(source: string): string {
  return source.endsWith("\n") ? source.slice(0, -1) : source;
}

/** A line of a source diff: `-` only in the one before, `+` only in the one after, ` ` in both. */
export interface DiffLine {
  readonly mark: "-" | "+" | " ";
  readonly text: string;
}

/** Every line of both sources, in order, by the longest run of lines that they share. A final newline doesn't count. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const [a, b] = [linesOf(before), linesOf(after)];
  // shared[i][j]: how many lines a[i..] and b[j..] share.
  const shared = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      shared[i]![j] = a[i] === b[j] ? shared[i + 1]![j + 1]! + 1 : Math.max(shared[i + 1]![j]!, shared[i]![j + 1]!);
    }
  }
  const lines: DiffLine[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ mark: " ", text: a[i++]! });
      j++;
    } else if (j === b.length || (i < a.length && shared[i + 1]![j]! >= shared[i]![j + 1]!)) {
      lines.push({ mark: "-", text: a[i++]! });
    } else {
      lines.push({ mark: "+", text: b[j++]! });
    }
  }
  return lines;
}

function linesOf(source: string): string[] {
  const text = withoutFinalNewline(source);
  return text === "" ? [] : text.split("\n");
}

/** When a version ran, as its button says: `14:02` on the day of `now`, else the date, such as `9 Dec`. */
export function versionTime(at: number, now: number): string {
  const date = new Date(at);
  if (date.toDateString() !== new Date(now).toDateString()) return `${date.getDate()} ${date.toLocaleString("en", { month: "short" })}`;
  return [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");
}
