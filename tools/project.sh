# shellcheck shell=bash disable=SC2034
# What the loop has to know about this project. loop.sh and boxed.sh are the same for any project, and
# everything they need from nb is here. Sourcing this file only defines things.

# Agents may not change what judges or runs them.
PROTECTED=(tools scripts .claude .github docs/LOOP.md)
# These run outside the sandbox too: git hooks, PATH, and the autoformat hook's prettier.
UNWRITABLE=("${PROTECTED[@]}" .git .venv node_modules/.bin/prettier)
# What every worktree reads from the clone. macOS checks each library when a new copy of it first
# loads, which takes half a minute for pandas.
SHARED=(.venv)
# What git ignores but a new worktree needs a copy of.
COPIED=(.nb/mpl shots node_modules 'packages/*/node_modules')
# Commands that agents may run outside Claude's sandbox, exactly as written. boxed.sh has its own.
OUTSIDE=("tools/boxed.sh bun run shots")
HOSTS=(registry.npmjs.org)

# For the agents and the checks that work in this folder.
project_env() {
	export PATH="$CLONE/.venv/bin:$SYSTEM_PATH"
	export MPLCONFIGDIR=$1/.nb/mpl                                # a font cache outside it is rebuilt on every import
	export BUN_INSTALL_CACHE_DIR=$1/node_modules/.cache/bun-install # the default is outside the sandbox
	export NB_SHOTS_CHROME_ARGS=--no-sandbox                      # Chrome cannot nest its sandbox in ours
}

# Once for the clone.
project_setup() {
	[[ ! -d $1/.nb/mpl ]] || return 0
	# The kernel tests skip rich output without these.
	uv venv -q --clear --python 3.12 "$1/.venv"
	uv pip install -q --python "$1/.venv/bin/python" pandas matplotlib
	"$1/.venv/bin/python" -c 'import matplotlib.pyplot' 2>/dev/null
}

# In each new worktree. This runs outside the sandbox, so no package may run a script.
project_install() {
	(cd "$1" && bun install --frozen-lockfile --ignore-scripts)
}

# One command per line. $1 is yes when the change is visible.
project_checks() {
	echo "bun install --frozen-lockfile"
	echo "bun run typecheck"
	echo "bun test"
	echo "python -m unittest discover kernel"
	[[ $1 != yes ]] || echo "bun run shots"
}
VISIBLE=(packages/web)

PRODUCT_SPEC=docs/brief.md

PLANNER_RULES="For web work, DESIGN.md and docs/wireframes/ decide the look, and the test plan names the scenes to add to packages/web/test/scenes.ts."

SDE_RULES="Before you finish, 'bun run typecheck', 'bun test' and 'python -m unittest discover kernel' must pass.
For a change to packages/web, add or update the scenes it affects in packages/web/test/scenes.ts and run 'tools/boxed.sh bun run shots' as a command of its own, with no pipe or redirect. Any other form fails here. Then open the PNGs in shots/ and compare them with docs/wireframes/ and DESIGN.md."

REVIEW_RULES="If packages/web changed, shots/ holds fresh screenshots: open every PNG the change affects.
To take screenshots, run 'tools/boxed.sh bun run shots' as a command of its own, with no pipe or redirect. Any other form fails here."
