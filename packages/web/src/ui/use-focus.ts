import type { RefObject } from "preact";
import { useLayoutEffect } from "preact/hooks";

/** Focuses `ref` on mount. On unmount, focuses what had focus before, unless focus left `within` for anything but `body`. */
export function useFocus(ref: RefObject<HTMLElement | null>, within: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const before = document.activeElement;
    const root = within.current;
    ref.current?.focus();
    return () => {
      const now = document.activeElement;
      if (before instanceof HTMLElement && (now === document.body || root?.contains(now))) before.focus();
    };
  }, []);
}
