// The first schema (docs/brief.md, "Storage"). Times are unix milliseconds.
// Paths are relative to the project folder. A hash is the hex sha256 the
// server computes for a cell's content (see matchCells in @nb/format) or, for
// blobs, of the blob's bytes in `.nb/blobs/`. Nothing here is JSON.
import type { Migration } from "../db.ts";

export const migration: Migration = {
  version: 1,
  name: "schema_v1",
  sql: `
-- One execution of one cell. seq is the run sequence number that freshness
-- compares; AUTOINCREMENT keeps it growing even after old runs are deleted.
CREATE TABLE runs (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  notebook    TEXT    NOT NULL,
  cell_hash   TEXT    NOT NULL,
  started_at  INTEGER NOT NULL,
  duration_ms INTEGER,
  status      TEXT    NOT NULL CHECK (status IN ('running', 'ok', 'error', 'interrupted'))
) STRICT;
CREATE INDEX runs_by_cell ON runs (notebook, cell_hash, seq);

-- What a run produced, in order. stream: name and text. error: ename, evalue
-- and, in text, the traceback entries concatenated as they are (each entry
-- ends in a newline and may span several lines); it reads back as a
-- one-entry traceback. display and result: their representations are in
-- output_data.
CREATE TABLE outputs (
  run    INTEGER NOT NULL REFERENCES runs (seq) ON DELETE CASCADE,
  idx    INTEGER NOT NULL,
  kind   TEXT    NOT NULL CHECK (kind IN ('stream', 'display', 'result', 'error')),
  name   TEXT    CHECK (name IN ('stdout', 'stderr')),
  ename  TEXT,
  evalue TEXT,
  text   TEXT,
  PRIMARY KEY (run, idx),
  CHECK ((kind = 'stream') = (name IS NOT NULL AND text IS NOT NULL)),
  CHECK ((kind = 'error') = (ename IS NOT NULL AND evalue IS NOT NULL AND text IS NOT NULL)),
  CHECK (kind NOT IN ('display', 'result') OR (name IS NULL AND ename IS NULL AND evalue IS NULL AND text IS NULL))
) STRICT;

-- The representations of one display or result output, richest first:
-- text inline, or the hash of a blob.
CREATE TABLE output_data (
  run  INTEGER NOT NULL,
  idx  INTEGER NOT NULL,
  pos  INTEGER NOT NULL,
  mime TEXT    NOT NULL,
  text TEXT,
  blob TEXT,
  PRIMARY KEY (run, idx, pos),
  FOREIGN KEY (run, idx) REFERENCES outputs (run, idx) ON DELETE CASCADE,
  CHECK ((text IS NULL) <> (blob IS NULL))
) STRICT;
CREATE INDEX output_data_by_blob ON output_data (blob) WHERE blob IS NOT NULL;

-- A cell edited from one hash to another, so its output history follows it.
CREATE TABLE lineage (
  id       INTEGER PRIMARY KEY,
  notebook TEXT    NOT NULL,
  old_hash TEXT    NOT NULL,
  new_hash TEXT    NOT NULL,
  at       INTEGER NOT NULL
) STRICT;
CREATE INDEX lineage_by_new ON lineage (notebook, new_hash);
CREATE INDEX lineage_by_old ON lineage (notebook, old_hash);

-- Every saved version of a notebook file.
CREATE TABLE file_history (
  id       INTEGER PRIMARY KEY,
  path     TEXT    NOT NULL,
  saved_at INTEGER NOT NULL,
  hash     TEXT    NOT NULL,
  content  TEXT    NOT NULL
) STRICT;
CREATE INDEX file_history_by_path ON file_history (path, saved_at);

-- A pinned output file and the cell that writes it. last_written is null
-- until the first write; message says what went wrong when status is 'failed'.
CREATE TABLE pins (
  path         TEXT    PRIMARY KEY,
  notebook     TEXT    NOT NULL,
  cell_hash    TEXT    NOT NULL,
  last_written INTEGER,
  status       TEXT    NOT NULL CHECK (status IN ('pending', 'written', 'failed')),
  message      TEXT,
  CHECK ((status = 'failed') = (message IS NOT NULL))
) STRICT;
`,
};
