// What a code cell's editor shows, sends and takes from the server, without the editor itself.
//
// The server sends every edit back to the page that made it. By then the user may have typed on, so showing
// it would undo that. `takes` tells such late news from news: it knows which of the page's edits are on their way.

/** What a page knows of a cell's source at the server. */
export interface Sync {
  /** The page's own sources that haven't come back, oldest first. */
  sent: string[];
  /** The server's last source, and the version of the notebook it came with. */
  source: string;
  version: number;
}

/** Takes in a source from the server, and returns whether the editor has to show it. */
export function takes(sync: Sync, source: string, version: number): boolean {
  const snapshot = version !== sync.version;
  const changed = source !== sync.source;
  sync.source = source;
  sync.version = version;
  // A snapshot is never an edit coming back. Where the file changed a cell, the server moves late edits to a new one.
  if (snapshot) {
    if (changed) sync.sent = [];
    return changed;
  }
  const own = sync.sent.indexOf(source);
  if (own !== -1) {
    sync.sent.splice(0, own + 1);
    return false;
  }
  return sync.sent.length === 0; // edits on their way will replace another client's
}

/** The text that an editor shows for a cell's source. */
export function textOf(source: string): string {
  return source.replace(/\r\n?/g, "\n").replace(/\n$/, "");
}

/** The source for an editor's text. */
export function sourceOf(text: string): string {
  return text === "" ? "" : `${text}\n`;
}

/** The one span in which `to` differs from `from`, as a CodeMirror change of `from`. */
export function difference(from: string, to: string): { from: number; to: number; insert: string } {
  const shorter = Math.min(from.length, to.length);
  let start = 0;
  while (start < shorter && from[start] === to[start]) start++;
  let end = 0;
  while (end < shorter - start && from.at(-1 - end) === to.at(-1 - end)) end++;
  return { from: start, to: from.length - end, insert: to.slice(start, to.length - end) };
}
