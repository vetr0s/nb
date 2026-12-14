// `nb help agents`: how an agent drives nb from a shell. It is a string in the CLI, so it always matches the binary.
// help.test.ts runs each `$ ` line on a copy of iris edited by its `# %%` line, and checks each `nb <word>` against
// the usage, so prose never puts a word after "nb" that isn't a command.
export const AGENT_GUIDE = `nb: a guide for agents

A notebook is a .nb.py file: plain Python with a "# %%" line before each cell. The file is
the source of truth. Outputs, run counts and the kernel live in a server that these commands
start. A browser tab on the notebook shares that kernel. The examples use iris.nb.py.

Find the notebook. It is a .nb.py file in the project, the nearest folder up with a
pyproject.toml. nb ls lists the projects opened in nb, the one opened last first.
  $ ls *.nb.py
  $ nb ls

Read the file, then see each code cell's number, name, first line, freshness, last status
and first output line. Nothing runs. "stale" means that after it ran, its code changed or
a file that it or a code cell above it read changed. nb status doesn't say which. In iris,
an edit to data/iris.csv makes every code cell stale, as the first one reads it. "order"
means that after it ran, a code cell above it ran, was edited, added or deleted, or the
kernel restarted or stopped. Until a run or a tab opens the notebook, every cell shows
"never run".
  $ nb status iris.nb.py

Edit the .nb.py file itself. A tab saves a person's edits to it at once, so read it again
first. While a tab is open, your save runs the cells you changed. Name a cell so a
reference to it survives a cell inserted above. Add name= to the end of its "# %%" line
and keep the flags already there. In iris the plot is the last cell:
  # %% pin="figures/petal.svg" hide name=plot

Run every code cell from the top, or one cell by number or name. Numbers count code cells
from 1. A run uses the live kernel and prints text outputs. It stops at the first error,
prints its traceback and exits 1. A cell run alone uses the variables that earlier runs
left in the kernel. After a restart, or when nb vars lists nothing, run from the top first.
  $ nb run iris.nb.py
  $ nb run iris.nb.py --cell plot

Print a cell's latest outputs again without running it. A plot prints nothing, and
nb status shows "Figure" for it. Write it to a PNG, then look at the image.
  $ nb out iris.nb.py 2
  $ nb out iris.nb.py plot --to fig.png

List the kernel's globals with their types, and each DataFrame's shape, columns and
dtypes, instead of printing a frame.
  $ nb vars iris.nb.py

The kernel keeps the code of each module it imported. After you edit a .py module that
the notebook imports, restart the kernel, which loses every variable, then run again.
  $ nb restart iris.nb.py
  $ nb run iris.nb.py

nb status, nb run and nb vars print one JSON object per line with --json.
nb --help lists every command.`;
