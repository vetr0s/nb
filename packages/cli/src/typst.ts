// Typst markup for `nb export --to typst`: string literals, and a markdown cell as markup.
//
// Prose is read by Bun's markdown parser, as the HTML report's is. Its text is escaped wherever Typst gives a mark a
// meaning. A block's start counts as a line's start in Typst, so a `.` after a digit is escaped too, else `1.` starts a
// list. A markdown image shows its alt text, as a missing or remote file would stop the compile. Raw HTML shows as
// text, as in the web. Soft and hard line breaks are both spaces, as the parser passes both as a newline.

/** A Typst string literal, on one line so that tidying the markup around it can't change it. */
export function typstString(text: string): string {
  return `"${text.replace(/[\\"]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"`;
}

/** A markdown cell as Typst markup. */
export function typstProse(markdown: string): string {
  let headers = 0; // header cells of the table being read, as GFM tables don't nest
  const block = (markup: string): string => `\n\n${markup}\n\n`;
  const oneLine = (markup: string): string => markup.replaceAll("\n", " ");
  const tidy = (markup: string): string => markup.replace(/\n{3,}/g, "\n\n").trim();
  // Code gets its text through `text` too, so it takes the escapes back out.
  const unescape = (markup: string): string => markup.replace(/\\(.)/gs, "$1");
  const markup = Bun.markdown.render(markdown, {
    text: (text) => text.replace(/[\\#*_`$<>@[\]=+\-/~]|(?<=^|\d)\./g, "\\$&"),
    heading: (children, { level }) => block(`${"=".repeat(level)} ${oneLine(children)}`),
    paragraph: (children) => block(oneLine(children)),
    html: (children) => block(oneLine(children.trim())),
    blockquote: (children) => block(`#quote(block: true)[${tidy(children)}]`),
    code: (children, meta) => {
      const lang = meta?.language === undefined ? "" : `, lang: ${typstString(meta.language)}`;
      return block(`#raw(${typstString(unescape(children).replace(/\n$/, ""))}, block: true${lang})`);
    },
    list: (children) => `\n${children}`,
    listItem: (children, { ordered, start = 1, index, checked }) => {
      const task = checked === undefined ? "" : checked ? "\\[x\\] " : "\\[ \\] ";
      return `${ordered ? `${start + index}.` : "-"} ${task}${tidy(children).replace(/\n(?=.)/g, "\n  ")}\n`;
    },
    hr: () => block("#line(length: 100%)"),
    table: (children) => {
      const columns = headers;
      headers = 0;
      return block(`#table(columns: ${columns}, ${children.slice(0, -", ".length)})`);
    },
    thead: (children) => `table.header(${children.slice(0, -", ".length)}), `,
    th: (children) => {
      headers += 1;
      return `[${children}], `;
    },
    td: (children) => `[${children}], `,
    strong: (children) => `#strong[${children}];`,
    emphasis: (children) => `#emph[${children}];`,
    strikethrough: (children) => `#strike[${children}];`,
    link: (children, { href }) => (href === "" ? children : `#link(${typstString(href)})[${children}];`), // typst refuses an empty URL
    image: (children) => children,
    codespan: (children) => `#raw(${typstString(unescape(children))});`,
  });
  return tidy(markup);
}
