import type { ComponentChildren } from "preact";

export interface ModeLineProps {
  /** Identity and state. The second segment is the path, which gives way first in a narrow window. */
  readonly left: readonly ComponentChildren[];
  /** Environment. */
  readonly right?: readonly ComponentChildren[];
}

export function ModeLine({ left, right = [] }: ModeLineProps) {
  return (
    <footer class="mode-line">
      <div class="mode-line-left">
        {left.map((segment, i) => (
          // A cut path shows whole on hover.
          <span title={i === 1 && typeof segment === "string" ? segment : undefined}>{segment}</span>
        ))}
      </div>
      {right.map((segment) => (
        <span>{segment}</span>
      ))}
    </footer>
  );
}
