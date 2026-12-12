// Markdown as HTML that is safe in the app's own page, where a script could run code as the user. `marked` escapes
// text, but passes raw HTML through and links to anything.
import { Marked, Renderer } from "marked";

const marked = new Marked({
  // Without these, raw HTML is text.
  tokenizer: { html: () => undefined, tag: () => undefined },
  renderer: {
    link(token) {
      if (!/^(https?:|mailto:)/i.test(token.href)) return this.parser.parseInline(token.tokens);
      return Renderer.prototype.link.call(this, token).replace("<a ", '<a target="_blank" rel="noreferrer" ');
    },
  },
});

export function renderMarkdown(source: string): string {
  return marked.parse(source, { async: false });
}

/**
 * The span of `source` that the `index`th top-level element of `renderMarkdown(source)` comes from, without its last
 * newlines, and `top`, where its first shown line starts: after a code fence, which shows no row.
 */
export function blockSpan(source: string, index: number): { readonly from: number; readonly top: number; readonly to: number } | undefined {
  let from = 0;
  for (const token of marked.lexer(source)) {
    // These two render nothing.
    if (token.type !== "space" && token.type !== "def" && index-- === 0) {
      const fenced = token.type === "code" && token.codeBlockStyle !== "indented";
      return { from, top: fenced ? from + token.raw.indexOf("\n") + 1 : from, to: from + token.raw.replace(/\n+$/, "").length };
    }
    from += token.raw.length;
  }
  return undefined;
}
