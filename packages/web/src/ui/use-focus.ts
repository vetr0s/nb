import type { RefObject } from "preact";
import { useLayoutEffect } from "preact/hooks";

/** Focuses `ref` on mount. On unmount, focuses what had focus before. */
export function useFocus(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const before = document.activeElement;
    ref.current?.focus();
    return () => {
      if (before instanceof HTMLElement) before.focus();
    };
  }, []);
}
