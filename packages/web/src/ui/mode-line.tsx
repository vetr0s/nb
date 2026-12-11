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
        {left.map((segment) => (
          <span>{segment}</span>
        ))}
      </div>
      {right.map((segment) => (
        <span>{segment}</span>
      ))}
    </footer>
  );
}
