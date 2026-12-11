import type { ComponentChildren } from "preact";

export interface ModeLineProps {
  /** Identity and state. */
  readonly left: readonly ComponentChildren[];
  /** Environment. */
  readonly right?: readonly ComponentChildren[];
}

export function ModeLine({ left, right = [] }: ModeLineProps) {
  return (
    <footer class="mode-line">
      {left.map((segment) => (
        <span>{segment}</span>
      ))}
      <span class="mode-line-spacer" />
      {right.map((segment) => (
        <span>{segment}</span>
      ))}
    </footer>
  );
}
