// Markdown as HTML that is safe in the app's own page, where a script could run code as the user. `marked` escapes
// text, but passes raw HTML through and links to anything. It recurses once per level of nesting, so thousands of
// levels overflow the stack. Such a cell shows its source as a code block, and a click in it goes to its start.
import { Marked, Renderer, type Token } from "marked";

const marked = new Marked({
  // Without these, raw HTML is text.
  tokenizer: { html: () => undefined, tag: () => undefined },
  renderer: {
    link(token) {
      if (!/^(https?:|mailto:)/i.test(token.href)) return this.parser.parseInline(token.tokens);
      return Renderer.prototype.link.call(this, token).replace("<a ", '<a target="_blank" rel="noreferrer" ');
    },
    // The server has no route for the files beside the notebook, so such an image is its alt text.
    image(token) {
      return /^(https?|data):/i.test(token.href) ? false : this.parser.parseInline(token.tokens);
    },
  },
});

export function renderMarkdown(source: string): string {
  try {
    return marked.parse(source, { async: false });
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return new Renderer().code({ type: "code", raw: source, text: source });
  }
}

/**
 * The span of `source` that the `index`th top-level element of `renderMarkdown(source)` comes from, without its last
 * newlines, `top`, where the first shown line of its `part`th part starts, and `after`, where the element's first line
 * below that part that shows a row starts, else the line below that part. Part 0 is the element, then come the code
 * blocks and tables inside it in the order they are shown. A code fence shows no row.
 */
export function blockSpan(
  source: string,
  index: number,
  part = 0,
): { readonly from: number; readonly top: number; readonly after: number; readonly to: number } | undefined {
  let tokens: Token[];
  try {
    tokens = marked.lexer(source);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return undefined;
  }
  let from = 0;
  for (const token of tokens) {
    // These two render nothing.
    if (token.type !== "space" && token.type !== "def" && index-- === 0) {
      const found = [[token, 0] as const, ...inside(token)][part];
      if (found === undefined) return undefined;
      const [shown, line] = found;
      const fenced = shown.type === "code" && shown.codeBlockStyle !== "indented";
      const start = (lines: number): number => {
        let at = from;
        for (let skip = lines; skip > 0 && source.includes("\n", at); skip--) at = source.indexOf("\n", at) + 1;
        return at;
      };
      const trimmed = (raw: string): string => raw.replace(/\n+$/, "");
      const to = from + trimmed(token.raw).length;
      const below = start(line + trimmed(shown.raw).split("\n").length);
      // A blank line, or one of only `>`, shows no row either.
      return { from, top: start(line + Number(fenced)), after: below + /^(?:[ \t>]*\n)*/.exec(source.slice(below, to))![0].length, to };
    }
    from += token.raw.length;
  }
  return undefined;
}

/** The code blocks and tables inside a token, in the order they are shown, and how many lines below its first each starts. */
function* inside(token: Token, line = 0): Generator<readonly [Token, number]> {
  // A list item or quote lexes its text without its indent or `>`, which keeps its lines.
  const children: readonly Token[] = token.type === "list" ? token.items : token.type === "list_item" || token.type === "blockquote" ? token.tokens : [];
  for (const child of children) {
    if (child.type === "code" || child.type === "table") yield [child, line];
    yield* inside(child, line);
    line += child.raw.split("\n").length - 1;
  }
}
