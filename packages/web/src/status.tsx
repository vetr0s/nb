// The bottom of the page: the mode line, and below it the echo area, which holds the hints and
// one message per line. ⌘K swaps the echo area for the minibuffer, with the mode line inside it.
// Status owns the minibuffer, so opening it doesn't draw the document again. One keydown listener
// on the window, in the capture phase so CodeMirror never sees them, runs the app's shortcuts.
// Every command runs through `run`, which first closes the minibuffer, so the focus it sets stays.
// `Restore from file history…` opens it again on the file's saved versions, of which one is picked.
// What all of it says comes from plain functions of the store, here and in commands.ts. Opened on a
// table column's button, it lists that column's actions first, which columns.tsx gives.
import { EditorView } from "@codemirror/view";
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Signal } from "@preact/signals";
import type { CellId, ClientOp } from "@nb/protocol";
import { showHelp } from "./assist.ts";
import { focusedColumn, type FocusedColumn } from "./columns.tsx";
import { actingOn, commands, keysOf, matching, savedVersions, type Command, type Page } from "./commands.ts";
import { sourceOf } from "./edits.ts";
import { sidebarCommand } from "./sidebar.tsx";
import type { Store } from "./store.ts";
import { themeCommand, type Theme } from "./theme.ts";
import { Minibuffer } from "./ui/minibuffer.tsx";
import { ModeLine } from "./ui/mode-line.tsx";
import { Toast } from "./ui/toast.tsx";

interface StatusProps {
  readonly store: Store;
  readonly send: (op: ClientOp) => void;
  /** The project's folder, as the page's URL has it. */
  readonly project: string;
  readonly theme: Signal<Theme>;
  readonly sidebar: Signal<boolean>;
  /** The cell whose history is open, if any. */
  readonly history: CellId | null;
  /** Opens a cell's history. */
  readonly compare: (cellId: CellId) => void;
}

const MAC = /Mac/.test(navigator.platform);

export function Status({ store, send, project, theme, sidebar, history, compare }: StatusProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cellId, setCellId] = useState<CellId | null>(null);
  const [column, setColumn] = useState<FocusedColumn | undefined>(undefined);
  /** It lists the saved versions of the file instead of the commands. */
  const [versions, setVersions] = useState(false);
  const pending = useRef<Command | null>(null);
  const listVersions = (): void => {
    send({ type: "fileHistory" });
    setVersions(true);
    setOpen(true);
  };
  const page: Page = { focus: focusCell, source: (id) => sourceOfCell(store, id), help: (id) => helpOfCell(store, send, id) };
  // The sidebar and the theme are the page's, so they work without a notebook too.
  const commandsOf = (id: CellId | null): Command[] => [
    ...commands(store, send, page, id, pinOf(id), id === null ? undefined : () => compare(id), listVersions),
    sidebarCommand(sidebar),
    themeCommand(theme, localStorage),
  ];

  const close = (): void => {
    setOpen(false);
    setQuery("");
    setVersions(false);
  };
  const run = (command: Command): void => {
    if (!open) return command.run();
    pending.current = command;
    close();
  };
  useLayoutEffect(() => {
    const command = pending.current;
    pending.current = null;
    command?.run();
  }, [open]);

  // Each time it is drawn, so it reads this drawing's `open`.
  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const { target } = event;
      if (event.isComposing || !(target instanceof Element) || target.closest("dialog") !== null) return;
      const keys = keysOf(event, MAC);
      if (keys === "⌘K") {
        event.preventDefault();
        event.stopPropagation();
        if (open) return document.querySelector<HTMLElement>(".minibuffer [role=combobox]")?.focus();
        setCellId(focusedCell());
        setColumn(
          focusedColumn((id, why) => {
            store.notice.value = why;
            focusCell(id);
          }),
        );
        return setOpen(true);
      }
      if (target.closest(".minibuffer") !== null) return;
      const command = commandsOf(focusedCell()).find((c) => c.keys === keys);
      if (command === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      // A held ⌘⇧L would flash the page between themes at the key's repeat rate.
      if (!event.repeat) run(command);
    };
    addEventListener("keydown", onKeyDown, true);
    return () => removeEventListener("keydown", onKeyDown, true);
  });

  const modeLine = <ModeLine left={leftSegments(store, project, history)} right={rightSegments(store, theme.value)} />;
  if (open) {
    const list = versions ? savedVersions(store, send) : [...(column?.commands ?? []), ...commandsOf(cellId)];
    const options = matching(list, query).map((command) => ({ ...command, onRun: () => run(command) }));
    const cell = actingOn(store, cellId);
    const target = versions ? (store.path.value ?? undefined) : column === undefined ? cell : `${cell} · column ${column.name}`;
    return (
      <Minibuffer value={query} onInput={setQuery} options={options} onClose={close} actingOn={target}>
        {modeLine}
      </Minibuffer>
    );
  }
  return (
    <>
      {modeLine}
      <div class="echo-area">
        <p class="echo-hints">
          <span>⌘K commands</span>
          <span>⌘B files</span>
          <span>⇧↵ run</span>
        </p>
        {notices(store).map((message) => (
          <Toast key={message}>{message}</Toast>
        ))}
      </div>
    </>
  );
}

/** The id of the cell that has focus in its editor, its outputs or its rendered markdown. */
function focusedCell(): CellId | null {
  return document.activeElement?.closest("[data-cell]")?.getAttribute("data-cell") ?? null;
}

/** Focuses a code cell's editor or a markdown cell's rendered text, and brings the whole cell into view. */
function focusCell(cellId: CellId): void {
  const id = CSS.escape(cellId);
  const target = document.querySelector<HTMLElement>(`.cell-code[data-cell="${id}"] .cm-content, .cell-prose[data-cell="${id}"]`);
  target?.focus();
  target?.closest(".cell")?.scrollIntoView({ block: "nearest" }); // the focus shows only the caret
}

/** A cell's editor. A markdown cell that was never opened has none. */
function viewOfCell(cellId: CellId): EditorView | null {
  const editor = document.querySelector<HTMLElement>(`.cell[data-cell="${CSS.escape(cellId)}"] .cm-editor`);
  return editor === null ? null : EditorView.findFromDOM(editor);
}

/** A cell's text as its editor shows it, as a source. */
function sourceOfCell(store: Store, cellId: CellId): string {
  const view = viewOfCell(cellId);
  return view === null ? (store.cells.value.find(({ id }) => id === cellId)?.source ?? "") : sourceOf(view.state.doc.toString());
}

/** Focuses a code cell's editor and shows help for the name at its caret. */
function helpOfCell(store: Store, send: (op: ClientOp) => void, cellId: CellId): void {
  const view = viewOfCell(cellId);
  if (view === null) return;
  view.focus();
  void showHelp(view, store, send);
}

/** What clicks the last `pin…` in a cell's outputs, if they have one. */
function pinOf(cellId: CellId | null): (() => void) | undefined {
  const button = (): HTMLElement | undefined =>
    [...document.querySelectorAll<HTMLElement>(`.outputs[data-cell="${CSS.escape(cellId ?? "")}"] [aria-haspopup=dialog]`)].at(-1);
  return button() === undefined ? undefined : () => button()?.click();
}

/** nb, the notebook's path, the cell whose history is open, how many code cells that have run are in each state of freshness, and how many are pinned. */
export function leftSegments(store: Store, project: string, history: CellId | null = null): ComponentChildren[] {
  const path = store.path.value;
  if (path === null) return ["nb"];
  const folder = project.replace(/\/+$/, "").split("/").at(-1);
  const states = [...store.runs.value.keys()].map((id) => store.freshness.value.get(id) ?? "fresh");
  const counts = [["●", "fresh"], ["◆", "stale"], ["◆", "order"]].flatMap(([marker, state]) => {
    const count = states.filter((s) => s === state).length;
    return count === 0 ? [] : [`${marker} ${count} ${state}`];
  });
  const pinned = store.cells.value.filter(({ kind, attrs }) => kind === "code" && attrs.some(({ key }) => key === "pin"));
  const stale = pinned.filter(({ id }) => store.pins.value.get(id) === "stale").length;
  const pins = `⌖ ${pinned.length} ${pinned.length === 1 ? "pin" : "pins"}${stale === 0 ? "" : ` · ${stale} stale`}`;
  const cell = actingOn(store, history);
  return [
    "nb",
    `${folder}/${path}`,
    ...(cell === undefined ? [] : [`history · ${cell}`]),
    ...(counts.length === 0 ? [] : [counts.join(" ")]),
    ...(pinned.length === 0 ? [] : [pins]),
  ];
}

/** Whether an outside editor is followed, the environment, the kernel's state, how many `nb run` and `nb attach` are connected, and the theme. */
export function rightSegments(store: Store, theme: Theme): ComponentChildren[] {
  const segments: ComponentChildren[] = [];
  if (store.version.value > 0) segments.push(<>⌁<span class="segment-words"> following editor</span></>);
  const env = store.env.value;
  if (env !== null) segments.push(`${env.tool} · py${env.python}`);
  const kernel = store.kernel.value;
  // Without a connection, the state is unknown.
  const connected = store.closed.value === null;
  if (kernel !== null && connected) segments.push(kernel.state === "busy" ? <Busy /> : kernel.state);
  const terms = store.terms.value;
  if (terms > 0 && connected) segments.push(<>{`⇄ ${terms}`}<span class="segment-words">{terms === 1 ? " term" : " terms"}</span></>);
  segments.push(theme === "vivendi" ? "☾ vivendi" : "☀ operandi");
  return segments;
}

function Busy() {
  return (
    <>
      <span class="spinner" aria-hidden="true" /> busy
    </>
  );
}

/** The messages for the echo area, each once: the kernel's, a failed save's, a refused operation's, the page's own, then those about cells. */
export function notices(store: Store): string[] {
  const { state, message } = store.kernel.value ?? {};
  const ofRunning = state === "busy" ? message : undefined;
  const cells = new Map<string, number[]>(); // the numbers of the code cells that each text is about
  let number = 0;
  for (const { id, kind } of store.cells.value) {
    if (kind === "code") number++;
    const run = store.runs.value.get(id);
    const ofRun = run !== undefined && run.finished === undefined ? ofRunning : run?.finished?.unrecorded;
    for (const text of [ofRun, run?.finished?.pinError, run?.finished?.oldImports, store.conflicts.value.get(id)]) {
      if (text === undefined) continue;
      const numbers = cells.get(text) ?? [];
      cells.set(text, kind === "code" ? [...numbers, number] : numbers);
    }
  }
  const ofCells = [...cells].map(([text, numbers]) =>
    numbers.length === 0 ? text : `${numbers.length > 1 ? "cells" : "cell"} ${numbers.join(", ")} · ${text}`,
  );
  const others = [message, store.saveError.value, store.rejected.value?.message, store.notice.value].flatMap((text) => text ?? []);
  return [...new Set(others.filter((text) => !cells.has(text))), ...ofCells];
}
