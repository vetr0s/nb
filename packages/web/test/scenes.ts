// What `bun run shots` captures. Each web change adds or updates the scenes it affects.

export interface Scene {
  readonly name: string;
  /** Brings the page into the state to capture: clicks, typing, waits. */
  readonly steps?: (view: Bun.WebView) => Promise<void>;
}

export const SCENES: readonly Scene[] = [{ name: "shell" }];
