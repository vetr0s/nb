import type { ComponentChildren } from "preact";
import { useId, useLayoutEffect, useRef } from "preact/hooks";

export interface DialogProps {
  readonly title: string;
  /** The equivalent CLI command, or the file change. */
  readonly command: string;
  readonly actions: ComponentChildren;
  readonly onClose: () => void;
  readonly children?: ComponentChildren;
}

/** A modal dialog. The caller unmounts it to close it. */
export function Dialog({ title, command, actions, onClose, children }: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close(); // gives focus back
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
