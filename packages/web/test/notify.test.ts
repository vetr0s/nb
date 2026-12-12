// Which finished runs get a browser notification, what it says, and when the page asks for permission.
// The `long-run-notice` scene checks that the page feeds it the real socket's messages and its own runs.
import { expect, test } from "bun:test";
import { PROTOCOL_VERSION, type RunStatus, type ServerBroadcast } from "@nb/protocol";
import { LONG_RUN, longRunNotices, type Desktop } from "../src/notify.ts";
import { applyBroadcast, createStore } from "../src/store.ts";

interface Shown {
  readonly title: string;
  readonly body: string | undefined;
  closed: boolean;
  click(): void;
}

/** A browser whose clock, focus and permission the test sets, and which records what it was asked to do. */
function fakeDesktop(permission: NotificationPermission = "granted") {
  const shown: Shown[] = [];
  const state = { time: 0, focused: false, asked: 0, focuses: 0 };
  class FakeNotification {
    static permission = permission;
    static requestPermission(): Promise<NotificationPermission> {
      state.asked++;
      return Promise.resolve(FakeNotification.permission);
    }
    onclick: Notification["onclick"] = null;
    readonly notice: Shown;
    constructor(title: string, options: NotificationOptions) {
      const click = (): unknown => this.onclick?.call(this as unknown as Notification, new Event("click"));
      this.notice = { title, body: options.body, closed: false, click };
      shown.push(this.notice);
    }
    close(): void {
      this.notice.closed = true;
    }
  }
  const desktop: Desktop = {
    Notification: FakeNotification,
    hasFocus: () => state.focused,
    focus: () => void state.focuses++,
    now: () => state.time,
  };
  return { desktop, shown, state };
}

/** A page on a.nb.py with markdown m1 and code cells c1 and c2, and what it shows of the runs it is told of. */
function page(permission?: NotificationPermission) {
  const fake = fakeDesktop(permission);
  const store = createStore();
  const notices = longRunNotices(store, fake.desktop);
  const hear = (message: ServerBroadcast): void => {
    applyBroadcast(store, message);
    notices.heard(message);
  };
  hear({
    type: "snapshot",
    protocol: PROTOCOL_VERSION,
    path: "a.nb.py",
    version: 0,
    cells: [
      { id: "m1", kind: "md", source: "# A", attrs: [] },
      { id: "c1", kind: "code", source: "x = 1", attrs: [] },
      { id: "c2", kind: "code", source: "y = 2", attrs: [] },
    ],
  });
  /** Runs `cellId` as seq `seq` for `ms`, and ends it with `status`. */
  const run = (cellId: string, seq: number, ms: number, status: RunStatus = "ok", yours = true): void => {
    hear({ type: "runStarted", cellId, seq, source: "", ...(yours ? { yours: true } : {}) });
    fake.state.time += ms;
    hear({ type: "runFinished", cellId, seq, status, reads: [] });
  };
  return { ...fake, notices, hear, run };
}

test("a long run that this page asked for notifies once it ends, if the page is out of sight", () => {
  const { shown, run } = page();
  run("c2", 7, LONG_RUN);
  expect(shown.map(({ title, body }) => [title, body])).toEqual([["Cell 2 finished", "a.nb.py"]]);
});

test("the notice says how the run ended", () => {
  const { shown, run } = page();
  run("c1", 1, LONG_RUN, "error");
  run("c2", 2, LONG_RUN, "interrupted");
  expect(shown.map(({ title }) => title)).toEqual(["Cell 1 failed", "Cell 2 was interrupted"]);
});

test("a shorter run notifies nothing", () => {
  const { shown, run } = page();
  run("c1", 1, LONG_RUN - 1);
  expect(shown).toEqual([]);
});

test("nothing notifies while the page has focus", () => {
  const { shown, state, run } = page();
  state.focused = true;
  run("c1", 1, LONG_RUN * 10);
  expect(shown).toEqual([]);
});

test("a run that another client asked for, or that a replay showed, notifies nothing", () => {
  const { shown, run } = page();
  run("c1", 1, LONG_RUN, "ok", false);
  expect(shown).toEqual([]);
});

test("a run is timed from its own start, not from when it was asked for or an earlier run began", () => {
  const { shown, state, hear } = page();
  hear({ type: "runStarted", cellId: "c1", seq: 1, source: "", yours: true });
  state.time += LONG_RUN - 1;
  hear({ type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [] });
  hear({ type: "runStarted", cellId: "c2", seq: 2, source: "", yours: true });
  state.time += LONG_RUN - 1;
  hear({ type: "runFinished", cellId: "c2", seq: 2, status: "ok", reads: [] });
  hear({ type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [] }); // a second end of a run notifies nothing either
  expect(shown).toEqual([]);
});

test("a run whose cell is gone notifies nothing", () => {
  const { shown, state, hear } = page();
  hear({ type: "runStarted", cellId: "c1", seq: 1, source: "", yours: true });
  hear({ type: "cellDeleted", cellId: "c1" });
  state.time += LONG_RUN;
  hear({ type: "runFinished", cellId: "c1", seq: 1, status: "ok", reads: [] });
  expect(shown).toEqual([]);
});

test("without permission nothing notifies", () => {
  for (const permission of ["default", "denied"] as const) {
    const { shown, run } = page(permission);
    run("c1", 1, LONG_RUN);
    expect(shown).toEqual([]);
  }
});

test("a click on the notice brings the page forward and closes the notice", () => {
  const { shown, state, run } = page();
  run("c1", 1, LONG_RUN);
  shown[0]!.click();
  expect(state.focuses).toBe(1);
  expect(shown[0]!.closed).toBe(true);
});

test("the page's first run asks for permission, once, and only if the browser hasn't been told", () => {
  const { notices, state } = page("default");
  notices.sent({ type: "edit", cellId: "c1", source: "x = 2", version: 0 });
  expect(state.asked).toBe(0);
  notices.sent({ type: "run", cellIds: ["c1"] });
  notices.sent({ type: "run", cellIds: ["c2"] });
  expect(state.asked).toBe(1);
  for (const permission of ["granted", "denied"] as const) {
    const answered = page(permission);
    answered.notices.sent({ type: "run", cellIds: ["c1"] });
    expect(answered.state.asked).toBe(0);
  }
});
