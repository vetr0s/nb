// Runs, their outputs and pinned files, the links between the versions of a cell, and the saved texts of notebook files,
// in the project database (schema v1, migration 0001, and the code of each run, migration 0002).
import type { Database } from "bun:sqlite";
import type { Output, OutputData, RunStatus, SavedVersion, Version } from "@nb/protocol";

/** A row of `outputs`; the schema's checks say which columns each kind fills. */
type OutputRow =
  | { readonly idx: number; readonly kind: "stream"; readonly name: "stdout" | "stderr"; readonly text: string }
  | { readonly idx: number; readonly kind: "error"; readonly ename: string; readonly evalue: string; readonly text: string }
  | { readonly idx: number; readonly kind: "display" | "result" };

/** A row of `output_data`: text or a blob, never both. */
type DataRow =
  | { readonly mime: string; readonly text: string; readonly blob: null }
  | { readonly mime: string; readonly text: null; readonly blob: string };

/** How the last write of a pinned file went. `message` says why it failed. */
export type PinWrite =
  | { readonly status: "pending" | "written"; readonly message?: undefined }
  | { readonly status: "failed"; readonly message: string };

/** Which cell was the last to try to write a pinned file, and whether it worked. */
export interface PinTry {
  readonly notebook: string;
  readonly hash: string;
  readonly written: boolean;
}

export class RunStore {
  constructor(private readonly db: Database) {}

  /** Record a run of `source` that is starting and return its sequence number. */
  start(notebook: string, cellHash: string, startedAt: number, source: string | null = null): number {
    const result = this.db.run(
      "INSERT INTO runs (notebook, cell_hash, started_at, status, source) VALUES (?, ?, ?, 'running', ?)",
      [notebook, cellHash, startedAt, source],
    );
    return Number(result.lastInsertRowid);
  }

  /** The finished runs of a hash and of every hash that `lineage` leads back to from it, oldest first. */
  history(notebook: string, hash: string): Omit<Version, "outputs">[] {
    // UNION, as an undo leaves loops in the links, such as A→A or A→B→A.
    return this.db
      .query<Omit<Version, "outputs">, [string, string]>(
        `WITH RECURSIVE version (hash) AS (
           SELECT ?1 UNION SELECT old_hash FROM lineage JOIN version ON new_hash = hash WHERE notebook = ?2
         )
         SELECT seq, started_at AS at, source FROM runs
         WHERE notebook = ?2 AND cell_hash IN version AND status != 'running' ORDER BY seq`,
      )
      .all(hash, notebook);
  }

  /** The latest finished run of each hash in a notebook. `source` is null for a run from before migration 2. */
  latestRuns(notebook: string): { seq: number; hash: string; status: RunStatus; source: string | null }[] {
    // SQLite takes the bare columns from the row that max() picked.
    return this.db
      .query<{ seq: number; hash: string; status: RunStatus; source: string | null }, [string]>(
        "SELECT max(seq) AS seq, cell_hash AS hash, status, source FROM runs WHERE notebook = ? AND status != 'running' GROUP BY cell_hash",
      )
      .all(notebook);
  }

  /** Store the `idx`-th output of a run. */
  addOutput(seq: number, idx: number, output: Output): void {
    this.db.transaction(() => {
      if (output.kind === "stream") {
        this.db.run("INSERT INTO outputs (run, idx, kind, name, text) VALUES (?, ?, 'stream', ?, ?)", [
          seq,
          idx,
          output.name,
          output.text,
        ]);
      } else if (output.kind === "error") {
        // The traceback entries are stored concatenated (see the migration).
        this.db.run("INSERT INTO outputs (run, idx, kind, ename, evalue, text) VALUES (?, ?, 'error', ?, ?, ?)", [
          seq,
          idx,
          output.ename,
          output.evalue,
          output.traceback.join(""),
        ]);
      } else {
        this.db.run("INSERT INTO outputs (run, idx, kind) VALUES (?, ?, ?)", [seq, idx, output.kind]);
        output.data.forEach((data, pos) => {
          this.db.run("INSERT INTO output_data (run, idx, pos, mime, text, blob) VALUES (?, ?, ?, ?, ?, ?)", [
            seq,
            idx,
            pos,
            data.mime,
            data.text ?? null,
            data.blob ?? null,
          ]);
        });
      }
    })();
  }

  /** A run's outputs so far, in order. A traceback comes back as one entry. */
  outputs(seq: number): Output[] {
    const rows = this.db.query<OutputRow, [number]>("SELECT idx, kind, name, ename, evalue, text FROM outputs WHERE run = ? ORDER BY idx");
    return rows.all(seq).map((row): Output => {
      switch (row.kind) {
        case "stream":
          return { kind: row.kind, name: row.name, text: row.text };
        case "error":
          return { kind: row.kind, ename: row.ename, evalue: row.evalue, traceback: row.text === "" ? [] : [row.text] };
        case "display":
        case "result":
          return { kind: row.kind, data: this.outputData(seq, row.idx) };
      }
    });
  }

  private outputData(seq: number, idx: number): OutputData[] {
    return this.db
      .query<DataRow, [number, number]>("SELECT mime, text, blob FROM output_data WHERE run = ? AND idx = ? ORDER BY pos")
      .all(seq, idx)
      .map(({ mime, text, blob }) => (blob === null ? { mime, text } : { mime, blob }));
  }

  finish(seq: number, status: RunStatus, durationMs: number): void {
    this.db.run("UPDATE runs SET status = ?, duration_ms = ? WHERE seq = ?", [status, durationMs, seq]);
  }

  /** Record how the write of a pinned file goes. Until it is `written` again, when it last was stays. */
  recordPin(path: string, notebook: string, cellHash: string, { status, message }: PinWrite, at: number): void {
    this.db.run(
      `INSERT INTO pins (path, notebook, cell_hash, last_written, status, message) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (path) DO UPDATE SET notebook = excluded.notebook, cell_hash = excluded.cell_hash,
         last_written = coalesce(excluded.last_written, last_written), status = excluded.status, message = excluded.message`,
      [path, notebook, cellHash, status === "written" ? at : null, status, message ?? null],
    );
  }

  /** The last try to write each pinned file of the project, by its path. */
  pins(): Map<string, PinTry> {
    const rows = this.db
      .query<{ path: string; notebook: string; hash: string; status: string }, []>("SELECT path, notebook, cell_hash AS hash, status FROM pins")
      .all();
    return new Map(rows.map(({ path, notebook, hash, status }) => [path, { notebook, hash, written: status === "written" }]));
  }

  /** Record that a cell was edited from one hash to another at that time, in the row `id` or else a new one. Returns the row. */
  link(id: number | null, notebook: string, oldHash: string, newHash: string, at: number): number {
    const result = this.db.run(
      "INSERT OR REPLACE INTO lineage (id, notebook, old_hash, new_hash, at) VALUES (?, ?, ?, ?, ?)",
      [id, notebook, oldHash, newHash, at],
    );
    return Number(result.lastInsertRowid);
  }

  /** Keep a text of a notebook file, saved at that time, in the row `id` or else a new one. Returns the row. */
  keepVersion(id: number | null, path: string, at: number, hash: string, text: string): number {
    const result = this.db.run(
      "INSERT OR REPLACE INTO file_history (id, path, saved_at, hash, content) VALUES (?, ?, ?, ?, ?)",
      [id, path, at, hash, text],
    );
    return Number(result.lastInsertRowid);
  }

  /** The hash of the newest kept text of a notebook file, or null if it has none. */
  latestHash(path: string): string | null {
    return this.db.query<{ hash: string }, [string]>("SELECT hash FROM file_history WHERE path = ? ORDER BY id DESC LIMIT 1").get(path)?.hash ?? null;
  }

  /** The kept texts of a notebook file, oldest first. */
  versions(path: string): SavedVersion[] {
    return this.db.query<SavedVersion, [string]>("SELECT id, saved_at AS at FROM file_history WHERE path = ? ORDER BY id").all(path);
  }

  /** One kept text of a notebook file. Null if the file has no version of that id. */
  savedText(path: string, id: number): string | null {
    const row = this.db.query<{ content: string }, [string, number]>("SELECT content FROM file_history WHERE path = ? AND id = ?").get(path, id);
    return row?.content ?? null;
  }

  /**
   * Delete a notebook's runs that have `keep` newer ones in the lineage of every cell that may have made them, except
   * those in `shown`. Returns how many. `cells` are the hashes in the notebook now.
   */
  prune(notebook: string, keep: number, cells: readonly string[], shown: ReadonlySet<number>): number {
    const runs = this.db
      .query<{ seq: number; hash: string; at: number }, [string]>(
        "SELECT seq, cell_hash AS hash, started_at AS at FROM runs WHERE notebook = ? ORDER BY seq DESC",
      )
      .all(notebook);
    // These stay, as sessions rewrite theirs.
    const links = this.db
      .query<{ from: string; to: string; at: number }, [string]>(
        'SELECT old_hash AS "from", new_hash AS "to", at FROM lineage WHERE notebook = ? ORDER BY at DESC, id DESC',
      )
      .all(notebook)
      .values();
    // Going back in time, the fewest newer runs in the lineage of any cell that may have had this hash.
    const newer = new Map<string, number>(cells.map((hash) => [hash, 0]));
    const old: number[] = [];
    let link = links.next().value;
    for (const { seq, hash, at } of runs) {
      // An edit at the same time as a run came first, as the run that an edit leads to can start at once.
      for (; link !== undefined && link.at > at; link = links.next().value) {
        newer.set(link.from, Math.min(newer.get(link.from) ?? Infinity, newer.get(link.to) ?? 0));
      }
      const count = newer.get(hash) ?? 0; // 0 for a deleted cell or scratch code
      if (count >= keep && !shown.has(seq)) old.push(seq);
      newer.set(hash, count + 1);
    }
    if (old.length === 0) return 0; // without taking the write lock
    this.db.transaction(() => {
      for (const seq of old) this.db.run("DELETE FROM runs WHERE seq = ?", [seq]);
    })();
    return old.length;
  }

  /** The notebooks that have runs. */
  notebooks(): string[] {
    return this.db.query<{ notebook: string }, []>("SELECT DISTINCT notebook FROM runs").all().map(({ notebook }) => notebook);
  }

  /** The blobs that outputs use. */
  blobs(): Set<string> {
    const rows = this.db.query<{ blob: string }, []>("SELECT DISTINCT blob FROM output_data WHERE blob IS NOT NULL").all();
    return new Set(rows.map(({ blob }) => blob));
  }

  /**
   * Mark runs still 'running' from an earlier server (it crashed or was
   * killed mid-run) as interrupted, so none stays running forever (#71).
   */
  closeStale(notebook: string): number {
    return this.db.run("UPDATE runs SET status = 'interrupted' WHERE notebook = ? AND status = 'running'", [notebook])
      .changes;
  }
}
