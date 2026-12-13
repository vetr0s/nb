// `nb help agents`: how an agent drives nb from a shell. It is a string in the CLI, so it always matches the binary.
// help.test.ts runs each `$ ` line on a copy of iris whose plot cell is named `plot`, and checks each `nb <word>` against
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
and first output line. Nothing runs. "stale" means its code, a cell above it or a file it
read changed after it ran. "order" means a cell above it ran after it, or the kernel
restarted. Until a run or a tab opens the notebook, every cell shows "never run".
  $ nb status iris.nb.py

Edit the .nb.py file itself. A tab saves a person's edits to it at once, so read it again
first. While a tab is open, your save runs the cells you changed. Name a cell on its
"# %%" line, so a reference to it survives a cell inserted above:
  # %% name=plot

Run every code cell from the top, or one cell by number or name. Numbers count code cells
from 1. A run uses the live kernel and prints text outputs. It stops at the first error,
prints its traceback and exits 1.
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
