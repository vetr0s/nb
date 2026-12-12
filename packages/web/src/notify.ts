// Tells whoever ran a cell that it finished after a long run, by a browser notification, if the page
// isn't in front of them then. Only runs that this page asked for count, timed from their `runStarted`,
// so another tab, or this one after a reload, stays quiet. Each run of a cell is one run, as in the
// protocol. Permission is asked for with the page's first run, as browsers ask only after a key or click.
import type { ClientOp, RunStatus, ServerBroadcast } from "@nb/protocol";
import { actingOn } from "./commands.ts";
import type { Store } from "./store.ts";

/** A run that took this many milliseconds or more is long. */
export const LONG_RUN = 30_000;

const ENDED: Readonly<Record<RunStatus, string>> = { ok: "finished", error: "failed", interrupted: "was interrupted" };

/** What it needs of the browser. */
export interface Desktop {
  readonly Notification: Pick<typeof Notification, "permission" | "requestPermission"> &
    (new (title: string, options: NotificationOptions) => Pick<Notification, "onclick" | "close">);
  /** Whether the page is in front of the person. */
  hasFocus(): boolean;
  /** Brings the page forward. */
  focus(): void;
  /** Milliseconds, as `performance.now()` gives them. */
  now(): number;
}

export interface LongRuns {
  /** Takes each op that the page sends. */
  sent(op: ClientOp): void;
  /** Takes each message, after the store did. */
  heard(message: ServerBroadcast): void;
}

export function longRunNotices(store: Store, desktop: Desktop): LongRuns {
  const { Notification } = desktop;
  /** When each run that this page asked for started, by seq. */
  const started = new Map<number, number>();
  let asked = false;
  return {
    sent(op) {
      if (op.type !== "run" || asked || Notification.permission !== "default") return;
      asked = true; // a dismissed prompt leaves "default", and asking again on every run would nag
      void Notification.requestPermission();
    },
    heard(message) {
      if (message.type === "runStarted" && message.yours) started.set(message.seq, desktop.now());
      if (message.type !== "runFinished") return;
      const start = started.get(message.seq);
      started.delete(message.seq);
      const cell = actingOn(store, message.cellId);
      if (start === undefined || desktop.now() - start < LONG_RUN || cell === undefined) return;
      if (desktop.hasFocus() || Notification.permission !== "granted") return;
      const notice = new Notification(`${cell.replace("cell", "Cell")} ${ENDED[message.status]}`, { body: store.path.value ?? "" });
      notice.onclick = () => {
        desktop.focus();
        notice.close();
      };
    },
  };
}
