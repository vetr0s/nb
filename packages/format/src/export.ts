// Export a notebook as a plain runnable Python script (docs/brief.md:
// `nb export x.nb.py --to py`).
//
// - Markers are dropped, so the result is an ordinary script.
// - Cells marked `skip` are dropped: they are excluded from run-all, so they
//   don't belong in a script that runs top to bottom.
// - Markdown cells are dropped, or kept as `# ` comments with `keepMarkdown`.
// - Leading text and cells with an invalid marker are code, and are kept.
// - Empty cells are dropped; the rest are separated by one blank line, and
//   the script ends with a newline. Line endings follow the notebook's `eol`.

import { hasAttr } from "./cell.ts";
import { addMarkdownPrefix, type Notebook } from "./serialize.ts";

export interface ExportPyOptions {
  /** Keep markdown cells as `# ` comment lines. Default: drop them. */
  readonly keepMarkdown?: boolean;
}

export function exportPy(notebook: Notebook, options: ExportPyOptions = {}): string {
  const blocks: string[] = [];
  for (const cell of notebook.cells) {
    if (hasAttr(cell, "skip")) continue;
    const isMarkdown = cell.kind === "md" && cell.invalidMarker === undefined;
    if (isMarkdown && options.keepMarkdown !== true) continue;
    const text = isMarkdown ? addMarkdownPrefix(cell.source) : cell.source;
    if (text.trim() === "") continue;
    blocks.push(text.endsWith("\n") ? text : `${text}\n`);
  }
  const script = blocks.join("\n");
  return notebook.eol === "\r\n" ? script.replace(/\r?\n/g, "\r\n") : script;
}
