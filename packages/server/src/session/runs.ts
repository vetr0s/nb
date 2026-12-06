// Runs and their outputs in the project database (schema v1, migration 0001).
import type { Database } from "bun:sqlite";
import type { Output, RunStatus } from "@nb/protocol";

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

  finish(seq: number, status: RunStatus, durationMs: number): void {
    this.db.run("UPDATE runs SET status = ?, duration_ms = ? WHERE seq = ?", [status, durationMs, seq]);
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
