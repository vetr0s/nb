// A pandas DataFrame's CSV as the table that the page shows and copies.

export interface Table {
  readonly header: string[];
  readonly rows: string[][];
  /** Whether it starts with the frame's index, whose columns are no columns of the frame. */
  readonly index: boolean;
}

/** The table in a CSV. `cut` drops the last row of one that may end in half of it. An index that only counts the rows is left out. */
export function tableOf(csv: string, cut: boolean): Table {
  const [header = [], ...rows] = parse(csv, cut);
  // A second name that is empty too is that of another index column.
  const counts = header[0] === "" && Boolean(header[1]) && rows.every((row, i) => row[0] === String(i));
  return counts ? { header: header.slice(1), rows: rows.map((row) => row.slice(1)), index: false } : { header, rows, index: true };
}

function parse(csv: string, cut: boolean): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i]!;
    if (char === '"') {
      if (!quoted && csv[i - 1] === '"') field += char; // the second one of a doubled quote
      quoted = !quoted;
    } else if (quoted || (char !== "," && char !== "\n")) {
      field += char;
    } else {
      row.push(field);
      field = "";
      if (char === "\n") {
        rows.push(row);
        row = [];
      }
    }
  }
  if (!cut && (row.length > 0 || field !== "")) rows.push([...row, field]);
  return rows;
}

/** A value as its cell shows it: at most six decimals and 50 characters. */
export function cellText(value: string): string {
  // With seven decimals, a float has at most ten digits before them. A longer number would change if rounded as one.
  const [, number, exponent = ""] = /^(-?\d{1,10}\.\d{7,})(e[+-]\d+)?$/.exec(value) ?? [];
  if (number !== undefined) return Number(number).toFixed(6).replace(/\.?0+$/, "") + exponent;
  const characters = [...value];
  return characters.length > 50 ? `${characters.slice(0, 49).join("")}…` : value;
}

export function markdownOf({ header, rows }: Table): string {
  const line = (values: readonly string[]): string =>
    `| ${values.map((value) => value.replaceAll("|", "\\|").replace(/\r\n?|\n/g, " ")).join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}
