import type { ComponentChildren } from "preact";

/** An echo-area message, in the flow of the page. */
export function Toast({ children }: { readonly children: ComponentChildren }) {
  return (
    <p class="toast" role="status">
      {children}
    </p>
  );
}
