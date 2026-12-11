import type { ComponentChildren, TargetedKeyboardEvent } from "preact";
import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useFocus } from "./use-focus.ts";

export interface MinibufferOption {
  readonly label: string;
  /** Words, such as "inserts code". */
  readonly hint?: string;
  /** A shortcut, such as ⌘⇧P. */
  readonly keys?: string;
  readonly onRun: () => void;
}

export interface MinibufferProps {
  readonly value: string;
  readonly onInput: (value: string) => void;
  /** What matches `value`. Filtering is the caller's job. */
  readonly options: readonly MinibufferOption[];
  readonly onClose: () => void;
  readonly actingOn?: string;
  /** Goes between the completions and the input, as the mode line does. */
  readonly children?: ComponentChildren;
}

/** A command input with its completions above. The caller unmounts it to close it. */
export function Minibuffer({ value, onInput, options, onClose, actingOn, children }: MinibufferProps) {
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const [at, setAt] = useState(0);
  const selected = Math.min(at, options.length - 1); // -1 without options
  useFocus(input, root);
  useLayoutEffect(() => list.current?.children[selected]?.scrollIntoView({ block: "nearest" }), [selected]);

  function onKeyDown(event: TargetedKeyboardEvent<HTMLInputElement>): void {
    if (event.isComposing) return;
    if (event.key === "Escape") return onClose();
    if (event.key === "Enter") {
      event.preventDefault(); // or it clicks a button that `onRun` gives focus
      return options[selected]?.onRun();
    }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault(); // or the caret jumps to an end of the text
    if (options.length > 0) setAt((selected + step + options.length) % options.length);
  }

  return (
    <div
      ref={root}
      class="minibuffer"
      onMouseDown={(event) => {
        if (event.target !== input.current) event.preventDefault(); // keeps focus in the input
      }}
    >
      <div class="minibuffer-completions">
        {actingOn !== undefined && <p class="minibuffer-acting-on">ACTING ON · {actingOn}</p>}
        <div ref={list} role="listbox" id={`${id}-list`} aria-label="Commands">
          {options.map((option, index) => (
            <div
              role="option"
              id={`${id}-${index}`}
              class="minibuffer-option"
              aria-selected={index === selected}
              onClick={option.onRun}
            >
              <span class="minibuffer-option-label">{option.label}</span>
              {option.hint !== undefined && <span class="minibuffer-option-hint">{option.hint}</span>}
              {option.keys !== undefined && <span class="minibuffer-option-keys">{option.keys}</span>}
            </div>
          ))}
        </div>
      </div>
      {children}
      <div class="minibuffer-input">
        <label for={`${id}-input`}>⌘K ›</label>
        <input
          ref={input}
          id={`${id}-input`}
          role="combobox"
          aria-expanded="true"
          aria-controls={`${id}-list`}
          aria-activedescendant={selected < 0 ? undefined : `${id}-${selected}`}
          value={value}
          onInput={(event) => {
            setAt(0);
            onInput(event.currentTarget.value);
          }}
          onKeyDown={onKeyDown}
        />
        <span class="minibuffer-hint">
          {options.length} {options.length === 1 ? "match" : "matches"} · ↑↓ · ↵ run · esc
        </span>
      </div>
    </div>
  );
}
