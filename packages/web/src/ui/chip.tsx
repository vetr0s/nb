import type { ComponentChildren } from "preact";

export type ChipStatus = "stale" | "order" | "synced" | "running";

const PREFIXES: Readonly<Record<ChipStatus, string>> = { stale: "◆", order: "◆", synced: "●", running: "●" };

export interface ChipProps {
  readonly status: ChipStatus;
  readonly children: ComponentChildren;
}

export function Chip({ status, children }: ChipProps) {
  return (
    <span class={`chip chip-${status}`}>
      <span aria-hidden="true">{PREFIXES[status]}</span> {children}
    </span>
  );
}
