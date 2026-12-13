// Completion and help from the live kernel, for a code cell's editor. Each request is an op that carries the editor's
// whole text and its caret, as the server's copy of the cell can lag behind, and it takes the answer with its `reqId`
// from the store. Completion opens by itself only after a `.`, as Enter takes a match: a list on every name typed would
// take Enter at the ends of lines. Ctrl-Space opens it anywhere. Help opens below the caret, and closes on Escape, on
// any change to the text or the caret, and when focus moves to another cell.
import { autocompletion, type CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, keymap, showTooltip } from "@codemirror/view";
import { effect, type Signal } from "@preact/signals";
import type { ClientOp } from "@nb/protocol";
import type { Store } from "./store.ts";

const NO_HELP = "No help for the name at the caret. Run the cell that defines it, then ask again once no cell is running.";

let lastReqId = 0;

/** Sends a request with a new reqId, and resolves with the answer in `latest` that has it, or null if `context` aborts. */
function ask<T extends { readonly reqId: number }>(latest: Signal<T | null>, send: (reqId: number) => void, context?: CompletionContext): Promise<T | null> {
  const reqId = ++lastReqId;
  return new Promise((resolve) => {
    let stop = (): void => {};
    const done = (answer: T | null): void => {
      stop();
      resolve(answer);
    };
    stop = effect(() => {
      const answer = latest.value;
      if (answer?.reqId === reqId) done(answer);
    });
    context?.addEventListener("abort", () => done(null));
    send(reqId);
  });
}

/** Asks the kernel after a `.` and on Ctrl-Space. An empty answer, or one after the query was aborted, shows no list. */
export function completionSource(store: Store, send: (op: ClientOp) => void): CompletionSource {
  return async (context) => {
    if (!context.explicit && context.matchBefore(/\.\w*$/) === null) return null;
    const code = context.state.doc.toString();
    const answer = await ask(store.completion, (reqId) => send({ type: "complete", reqId, code, cursor: context.pos }), context);
    if (answer === null || answer.matches.length === 0) return null;
    return { from: answer.start, to: answer.end, options: answer.matches.map((label) => ({ label })), validFor: /^\w*$/ };
  };
}

/** The kernel's help for the name at `cursor` in `code`, or what to do when it has none. */
export async function askHelp(store: Store, send: (op: ClientOp) => void, code: string, cursor: number): Promise<string> {
  const answer = await ask(store.help, (reqId) => send({ type: "inspect", reqId, code, cursor }));
  return answer?.text ?? NO_HELP;
}

interface OpenHelp {
  /** Where the caret was. */
  readonly pos: number;
  readonly text: string;
  /** Unlike any other help's, for `aria-describedby`. */
  readonly id: string;
}

const setHelp = StateEffect.define<OpenHelp | null>();
let helps = 0;

const help = StateField.define<OpenHelp | null>({
  create: () => null,
  update: (open, tr) => {
    for (const e of tr.effects) if (e.is(setHelp)) return e.value;
    return tr.docChanged || !tr.newSelection.eq(tr.startState.selection) ? null : open;
  },
  provide: (field) => [
    showTooltip.from(field, (open) => open && { pos: open.pos, above: false, create: () => ({ dom: helpDom(open) }) }),
    EditorView.contentAttributes.from(field, (open): Record<string, string> => (open === null ? {} : { "aria-describedby": open.id })),
  ],
});

function helpDom({ text, id }: OpenHelp): HTMLElement {
  const dom = document.createElement("div");
  dom.className = "help";
  dom.id = id;
  dom.role = "tooltip";
  dom.textContent = text;
  dom.tabIndex = -1; // else Chrome makes the scroller a tab stop, and Tab no longer moves to the next cell
  dom.addEventListener("mousedown", (event) => event.preventDefault()); // a click keeps focus in the editor
  return dom;
}

function closeHelp(view: EditorView): boolean {
  if (view.state.field(help) === null) return false;
  view.dispatch({ effects: setHelp.of(null) });
  return true;
}

/** Asks for help at the caret, and shows it there once it comes if the text and the caret are still as they were. */
export async function showHelp(view: EditorView, store: Store, send: (op: ClientOp) => void): Promise<void> {
  const { state } = view;
  const pos = state.selection.main.head;
  const text = await askHelp(store, send, state.doc.toString(), pos);
  if (view.state.doc !== state.doc || !view.state.selection.eq(state.selection)) return;
  view.dispatch({ effects: setHelp.of({ pos, text, id: `help-${++helps}` }) });
}

/** Completion and help for a code cell's editor. */
export function assist(store: Store, send: (op: ClientOp) => void): Extension {
  return [
    // Ties keep the kernel's order, as the sort is stable.
    autocompletion({ override: [completionSource(store, send)], icons: false, compareCompletions: () => 0 }),
    help,
    keymap.of([{ key: "Escape", run: closeHelp }]),
    EditorView.domEventHandlers({
      blur: ({ relatedTarget }, view) => {
        const to = relatedTarget instanceof Element ? relatedTarget.closest("[data-cell]") : null;
        if (to !== null && to.getAttribute("data-cell") !== view.dom.closest("[data-cell]")?.getAttribute("data-cell")) closeHelp(view);
      },
    }),
  ];
}
