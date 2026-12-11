import type { ComponentChildren, RefObject } from "preact";
import { useId, useLayoutEffect, useRef } from "preact/hooks";

export interface DialogProps {
  readonly title: string;
  /** The equivalent CLI command, or the file change. */
  readonly command: string;
  readonly actions: ComponentChildren;
  readonly onClose: () => void;
  /** The button that it opens under. Without one, it opens in the middle of the window. */
  readonly under?: RefObject<HTMLElement | null>;
  readonly children?: ComponentChildren;
}

/** A modal dialog. The caller unmounts it to close it. */
export function Dialog({ title, command, actions, onClose, under, children }: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    const button = under?.current;
    const place = (): void => {
      if (button) placeUnder(element, button);
    };
    button?.focus(); // Safari doesn't when it is clicked, and the dialog gives focus back to what had it
    element.showModal();
    place();
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("resize", place);
      element.close(); // gives focus back
    };
  }, []);

  return (
    <dialog ref={dialog} class="dialog" aria-labelledby={titleId} onCancel={onClose}>
      <h2 id={titleId}>{title}</h2>
      {children}
      <pre class="dialog-command">{command}</pre>
      <div class="dialog-actions">{actions}</div>
    </dialog>
  );
}

/** Puts a dialog's top right corner at a button's bottom right one, or as much higher as it takes to fit in the window. */
function placeUnder(dialog: HTMLDialogElement, button: HTMLElement): void {
  const { right, bottom } = button.getBoundingClientRect();
  const left = Math.max(0, right - dialog.offsetWidth);
  const top = Math.max(0, Math.min(bottom, window.innerHeight - dialog.offsetHeight));
  Object.assign(dialog.style, { inset: `${top}px auto auto ${left}px`, margin: "0" });
}
