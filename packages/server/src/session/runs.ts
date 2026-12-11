// Runs, their outputs and the links between the versions of a cell, in the project database (schema v1, migration 0001).
import type { Database } from "bun:sqlite";
import type { Output, OutputData, RunStatus } from "@nb/protocol";

/** A row of `outputs`; the schema's checks say which columns each kind fills. */
type OutputRow =
  | { readonly idx: number; readonly kind: "stream"; readonly name: "stdout" | "stderr"; readonly text: string }
  | { readonly idx: number; readonly kind: "error"; readonly ename: string; readonly evalue: string; readonly text: string }
  | { readonly idx: number; readonly kind: "display" | "result" };

/** A row of `output_data`: text or a blob, never both. */
type DataRow =
  | { readonly mime: string; readonly text: string; readonly blob: null }
  | { readonly mime: string; readonly text: null; readonly blob: string };

/** A version of a cell and all that it was edited from, each with the time of the edit that ended it. */
function editedFrom(last: string, linksTo: ReadonlyMap<string, readonly { readonly from: string; readonly at: number }[]>): Map<string, number> {
  const versions = new Map([[last, Infinity]]);
  for (const [hash, until] of versions) {
    for (const { from, at } of linksTo.get(hash) ?? []) {
      if (at > until || at <= (versions.get(from) ?? -1)) continue;
      versions.delete(from); // so that the loop visits it, again if need be
      versions.set(from, at);
    }
  }
  return versions;
}

export class RunStore {
  constructor(private readonly db: Database) {}

  /** Record a run that is starting and return its sequence number. */
  start(notebook: string, cellHash: string, startedAt: number): number {
    const result = this.db.run(
      "INSERT INTO runs (notebook, cell_hash, started_at, status) VALUES (?, ?, ?, 'running')",
      [notebook, cellHash, startedAt],
    );
    return Number(result.lastInsertRowid);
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

  /** Record that a cell was edited from one hash to another, in the row `id` or else a new one. Returns the row. */
  link(id: number | null, notebook: string, oldHash: string, newHash: string, at: number): number {
    const result = this.db.run(
      "INSERT OR REPLACE INTO lineage (id, notebook, old_hash, new_hash, at) VALUES (?, ?, ?, ?, ?)",
      [id, notebook, oldHash, newHash, at],
    );
    return Number(result.lastInsertRowid);
  }

  /**
   * Delete a notebook's runs, except the newest `keep` of each lineage and those in `shown`. Returns how many. A lineage
   * is a version of a cell with all that it was edited from. One ends at each of `cells`, the hashes in the notebook now.
   */
  prune(notebook: string, keep: number, cells: readonly string[], shown: ReadonlySet<number>): number {
    const runs = this.db
      .query<{ seq: number; hash: string; at: number }, [string]>("SELECT seq, cell_hash AS hash, started_at AS at FROM runs WHERE notebook = ?")
      .all(notebook);
    // These stay, as sessions rewrite theirs.
    const links = this.db
      .query<{ from: string; to: string; at: number }, [string]>('SELECT old_hash AS "from", new_hash AS "to", at FROM lineage WHERE notebook = ? ORDER BY id DESC')
      .all(notebook);
    const runsOf = Map.groupBy(runs, ({ hash }) => hash);
    const linksTo = Map.groupBy(links, ({ to }) => to);
    const current = new Set(cells);
    const seen = new Set<string>();
    const lineages: (typeof runs)[] = [];
    // The newest link first: what it leads to is the last version of its cell.
    for (const last of new Set([...current, ...links.map(({ to }) => to)])) {
      if (seen.has(last) && !current.has(last)) continue;
      const versions = editedFrom(last, linksTo);
      for (const hash of versions.keys()) seen.add(hash);
      // After the edit that ended a version, its runs are those of a copy.
      lineages.push([...versions].flatMap(([hash, until]) => (runsOf.get(hash) ?? []).filter(({ at }) => at <= until)));
    }
    const linked = new Set(lineages.flat());
    const unlinked = Map.groupBy(runs.filter((run) => !linked.has(run)), ({ hash }) => hash); // e.g. of scratch code
    const kept = new Set(shown);
    for (const lineage of [...lineages, ...unlinked.values()]) {
      for (const { seq } of lineage.sort((a, b) => b.seq - a.seq).slice(0, keep)) kept.add(seq);
    }
    const old = runs.filter(({ seq }) => !kept.has(seq));
    if (old.length === 0) return 0; // without taking the write lock
    this.db.transaction(() => {
      for (const { seq } of old) this.db.run("DELETE FROM runs WHERE seq = ?", [seq]);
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
