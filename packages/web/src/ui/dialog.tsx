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
    under?.current?.focus(); // Safari doesn't when it is clicked, and the dialog gives focus back to what had it
    element.showModal();
    return () => element.close(); // gives focus back
  }, []);
  useLayoutEffect(() => {
    const place = (): void => {
      if (under?.current) placeUnder(dialog.current!, under.current);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }); // each time it is drawn, as the command can wrap onto another line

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
  const { width, height } = dialog.getBoundingClientRect(); // not offsetHeight, which is rounded
  const left = Math.max(0, right - width);
  const top = Math.max(0, Math.min(bottom, window.innerHeight - height));
  Object.assign(dialog.style, { inset: `${top}px auto auto ${left}px`, margin: "0" });
}
