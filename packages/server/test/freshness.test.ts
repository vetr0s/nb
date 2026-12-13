import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecuteRequest, Freshness, KernelMessage } from "@nb/protocol";
import { openDb } from "../src/db/db.ts";
import { NotebookFile } from "../src/session/file.ts";
import { computeFreshness, type FreshnessCell } from "../src/session/freshness.ts";
import { Session, type SessionKernel } from "../src/session/session.ts";
import { FakeClient } from "./fixtures/fake-client.ts";

// Shorthand: [id, kind, current hash, run seq, run hash, changedAt, orderedAt, inputsChangedAt].
// No run when seq is undefined; the run hash defaults to the current hash.
type Row = [string, "code" | "md", string, number?, string?, number?, number?, number?];

function cells(rows: Row[]): FreshnessCell[] {
  return rows.map(([id, kind, hash, seq, runHash, changedAt, orderedAt, inputsChangedAt]) => ({
    id,
    kind,
    hash,
    ...(seq === undefined ? {} : { run: { seq, hash: runHash ?? hash } }),
    ...(changedAt === undefined ? {} : { changedAt }),
    ...(orderedAt === undefined ? {} : { orderedAt }),
    ...(inputsChangedAt === undefined ? {} : { inputsChangedAt }),
  }));
}

const u = undefined;
// The fourth entry, if any, is when the kernel was last lost.
const table: [string, Row[], Freshness[], number?][] = [
  ["nothing ran yet: nothing to show", [["a", "code", "h1"], ["b", "code", "h2"]], ["fresh", "fresh"]],
  ["ran top to bottom", [["a", "code", "h1", 1], ["b", "code", "h2", 2]], ["fresh", "fresh"]],
  ["edited since its run: stale, and order below", [["a", "code", "h1-new", 1, "h1", 2], ["b", "code", "h2", 2]], ["stale", "order"]],
  ["a cell above re-ran after it: order", [["a", "code", "h1", 3], ["b", "code", "h2", 2]], ["fresh", "order"]],
  ["order reaches every cell below", [["a", "code", "h1", 5], ["b", "code", "h2", 2], ["c", "code", "h3", 3]], ["fresh", "order", "order"]],
  ["a cell that ran after the change is fresh again", [["a", "code", "h1", 3, u, 2], ["b", "code", "h2", 4]], ["fresh", "fresh"]],
  ["stale wins over order", [["a", "code", "h1", 3], ["b", "code", "h2-new", 2, "h2"]], ["fresh", "stale"]],
  ["a cell inserted above a run marks it order", [["new", "code", "h0", u, u, 2], ["b", "code", "h2", 2]], ["fresh", "order"]],
  ["fresh session: running only a later cell is fresh", [["a", "code", "h1"], ["b", "code", "h2"], ["c", "code", "h3", 1]], ["fresh", "fresh", "fresh"]],
  ["cells above running earlier don't matter", [["a", "code", "h1", 1], ["b", "code", "h2", 7], ["c", "code", "h3", 8]], ["fresh", "fresh", "fresh"]],
  ["moved below a later run: order", [["b", "code", "h2", 4], ["a", "code", "h1", 2]], ["fresh", "order"]],
  ["markdown is always fresh and never marks", [["m", "md", "hm", u, u, 5], ["a", "code", "h1", 1]], ["fresh", "fresh"]],
  ["an edit above, then edited back: still order", [["a", "code", "h1", 1, u, 3], ["b", "code", "h2", 2]], ["fresh", "order"]],
  ["a cell above deleted after it ran: order", [["a", "code", "h1", 1], ["c", "code", "h3", 3, u, u, 3]], ["fresh", "order"]],
  ["an input file changed after its run: stale, and stale below", [["a", "code", "h1", 1, u, u, u, 2], ["b", "code", "h2", 2]], ["stale", "stale"]],
  ["cells that ran after the input changed stay fresh", [["a", "code", "h1", 3, u, u, u, 2], ["b", "code", "h2", 4]], ["fresh", "fresh"]],
  ["an input change below doesn't reach up", [["a", "code", "h1", 1], ["b", "code", "h2", 2, u, u, u, 2]], ["fresh", "stale"]],
  ["a deletion before it ran doesn't matter", [["a", "code", "h1", 1], ["c", "code", "h3", 4, u, u, 3]], ["fresh", "fresh"]],
  ["the kernel was lost after its runs: order, the first cell too", [["a", "code", "h1", 1], ["m", "md", "hm"], ["b", "code", "h2", 2]], ["order", "fresh", "order"], 2],
  ["a run after the kernel was lost is fresh, as in a fresh session", [["a", "code", "h1", 1], ["b", "code", "h2", 3]], ["order", "fresh"], 2],
  ["stale wins over a lost kernel", [["a", "code", "h1-new", 1, "h1"]], ["stale"], 1],
  ["a cell with no output stays fresh when the kernel is lost", [["a", "code", "h1"]], ["fresh"], 1],
];

describe("freshness rules", () => {
  for (const [name, rows, expected, kernelLostAt] of table) {
    test(name, () => {
      const states = computeFreshness(cells(rows), kernelLostAt);
      expect(rows.map(([id]) => states.get(id))).toEqual(expected);
    });
  }
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const NOTEBOOK = "# %%\na = 1\n";

interface Setup {
  session: Session;
  client: FakeClient;
  db: Database;
  /** Run the cell to its end. */
  run: (cellId: string) => void;
}

/** A session on a followed file, with c1 run and an empty code cell c2 inserted above it. */
async function insertedAbove(): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "nb-freshness-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "demo.nb.py");
  writeFileSync(path, NOTEBOOK);
  let listener: (message: KernelMessage) => void = () => {};
  const ran: ExecuteRequest[] = [];
  const kernel: SessionKernel = {
    ready: true,
    send: (request) => void (request.type === "execute" && ran.push(request)),
    onMessage: (listen) => {
      listener = listen;
      return () => {};
    },
    onExit: () => () => {},
    interrupt: () => {},
    restart: async () => undefined,
    stop: async () => {},
    shutdown: async () => {},
  };
  const db = openDb(":memory:");
  const file = new NotebookFile(path);
  const session = new Session({ project: dir, path: "demo.nb.py", text: await file.read(), kernel, db });
  cleanups.push(() => db.close());
  cleanups.push(() => session.stopWatching());
  session.follow(file);
  const client = new FakeClient();
  session.join(client);
  const run = (cellId: string): void => {
    session.apply(client, { type: "run", cellIds: [cellId] });
    listener({ type: "done", exec_id: ran.at(-1)?.exec_id ?? "", status: "ok", reads: [] });
  };
  run("c1");
  session.apply(client, { type: "insert", after: null, kind: "code", source: "" });
  expect(session.cellIds()).toEqual(["c2", "c1"]);
  return { session, client, db, run };
}

async function restart({ session, client }: Setup): Promise<void> {
  const idle = client.next((m) => m.type === "kernel" && m.state === "idle");
  session.apply(client, { type: "restart" });
  await idle;
}

/** The last freshness the client was told for the cell. */
function stateOf(client: FakeClient, cellId: string): Freshness {
  return client.got.flatMap((m) => (m.type === "freshness" ? m.cells : [])).findLast((c) => c.cellId === cellId)?.state ?? "fresh";
}

const removals: [string, (setup: Setup) => Promise<void>][] = [
  ["a delete", async ({ session, client }) => session.apply(client, { type: "delete", cellId: "c2" })],
  [
    "an outside save",
    async ({ session }) => {
      await session["saved"]; // the file has c2, as the merge only removes what it last saved
      session.reload(NOTEBOOK);
    },
  ],
  [
    "a restore",
    async ({ session, client, db }) => {
      const { lastInsertRowid } = db.run("INSERT INTO file_history (path, saved_at, hash, content) VALUES ('demo.nb.py', 5, 'h', ?)", [NOTEBOOK]);
      session.apply(client, { type: "restore", id: Number(lastInsertRowid) });
    },
  ],
];

describe("a code cell removed above a run", () => {
  for (const [how, remove] of removals) {
    test(`that never ran, by ${how}, leaves the run fresh`, async () => {
      const setup = await insertedAbove();
      await remove(setup);
      expect(setup.session.cellIds()).toEqual(["c1"]);
      expect(stateOf(setup.client, "c1")).toBe("fresh");
    });

    test(`that ran, by ${how}, marks the run order`, async () => {
      const setup = await insertedAbove();
      setup.run("c2");
      setup.run("c1");
      expect(stateOf(setup.client, "c1")).toBe("fresh");
      await remove(setup);
      expect(setup.session.cellIds()).toEqual(["c1"]);
      expect(stateOf(setup.client, "c1")).toBe("order");
    });

    test(`that last ran before a restart, by ${how}, leaves a later run fresh`, async () => {
      const setup = await insertedAbove();
      setup.run("c2");
      await restart(setup);
      setup.run("c1");
      expect(stateOf(setup.client, "c1")).toBe("fresh");
      await remove(setup);
      expect(setup.session.cellIds()).toEqual(["c1"]);
      expect(stateOf(setup.client, "c1")).toBe("fresh");
    });

    test(`that ran after a restart, by ${how}, marks the run order`, async () => {
      const setup = await insertedAbove();
      await restart(setup);
      setup.run("c2");
      setup.run("c1");
      expect(stateOf(setup.client, "c1")).toBe("fresh");
      await remove(setup);
      expect(setup.session.cellIds()).toEqual(["c1"]);
      expect(stateOf(setup.client, "c1")).toBe("order");
    });
  }
});
