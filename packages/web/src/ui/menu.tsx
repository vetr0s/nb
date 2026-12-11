import type { TargetedKeyboardEvent } from "preact";
import { useId, useRef } from "preact/hooks";
import { useFocus } from "./use-focus.ts";

export interface MenuItem {
  readonly label: string;
  readonly onSelect: () => void;
}

export interface MenuProps {
  readonly label: string;
  readonly items: readonly MenuItem[];
  /** What the items do besides their label, such as "inserts a code cell". */
  readonly footer: string;
  readonly onClose: () => void;
}

/** A popover list under its nearest positioned ancestor. The caller unmounts it to close it. */
export function Menu({ label, items, footer, onClose }: MenuProps) {
  const root = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const footerId = useId();
  useFocus(first, root);

  function onKeyDown(event: TargetedKeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault(); // or it closes a dialog that the menu is in
      event.stopPropagation();
      return onClose();
    }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault(); // or the page scrolls
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    const at = buttons.findIndex((button) => button === document.activeElement);
    buttons.at((at + step) % buttons.length)?.focus();
  }

  return (
    <div
      ref={root}
      class="menu"
      onMouseDown={(event) => event.preventDefault()} // keeps focus on an item
    >
      <div role="menu" aria-label={label} aria-describedby={footerId} onKeyDown={onKeyDown}>
        {items.map((item, at) => (
          <button ref={at === 0 ? first : null} type="button" role="menuitem" class="menu-item" onClick={item.onSelect}>
            {item.label}
          </button>
        ))}
      </div>
      <p class="menu-footer" id={footerId}>
        {footer}
      </p>
    </div>
  );
}
