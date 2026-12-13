#set document(title: "report.nb.py")
#show raw.where(block: true, lang: "python"): block.with(fill: luma(242), inset: 8pt, radius: 4pt, width: 100%)
#let csv-cell(value) = if value.match(regex("^-?\\d{1,10}\\.\\d{7,}$")) == none { value } else { str(calc.round(float(value), digits: 6)) }
#let csv-table(path) = { let rows = csv(path); table(columns: rows.first().len(), table.header(..rows.first().map(strong)), ..rows.slice(1).flatten().map(csv-cell)) }

#raw("\"\"\"Text before the first marker is code.\"\"\"", block: true, lang: "python")

= Iris quick look

Load the #emph[sample]; data & plot it.

#raw("import sys\nprint(\"a < b\")\nprint(\"careful\", file=sys.stderr)\nprint(\"done\")", block: true, lang: "python")

#raw("a < b\ncareful\ndone", block: true)

#raw("df.groupby(\"species\").mean()", block: true, lang: "python")

#csv-table("report_files/1.csv")

#raw("fig = df.plot.scatter(x=\"petal_length\", y=\"petal_width\")", block: true, lang: "python")

#image("report_files/2.png", alt: "Figure")

#raw("Logo()", block: true, lang: "python")

#image("report_files/3.svg", alt: "Logo [made] with \\ marks")

#raw("output kept in reports", block: true)

#raw("fence = \"```\"\n1 / 0", block: true, lang: "python")

#text(fill: rgb("#a60000"), raw("Traceback (most recent call last):\n  File \"<cell>\", line 2, in <module>\nZeroDivisionError: division by zero", block: true))

#raw("big", block: true, lang: "python")

#raw("big text", block: true)
