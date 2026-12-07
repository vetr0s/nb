# The loop's edits to BACKLOG.md and IDEAS.md when an item merges, so that no agent edits them.
#
#   jq -n --rawfile backlog BACKLOG.md --rawfile ideas IDEAS.md --rawfile new <notes> \
#      --argjson sorted '[{note, kind, slug, title, text, accept}]' --arg slug <item> -f backlog.jq
#
# Ticks the item, deletes the notes tagged with it, and adds the new notes. A new note whose item is
# not open becomes [standalone]. Then it acts on triage:
# `note` is the exact text of a [standalone] note. A bug becomes an item under "## Bugs", an idea
# moves to IDEAS.md, and anything else is dropped. A note that is already gone is left alone, and so
# is a bug when MAX_BUGS are open. Prints {backlog, ideas}.

def MAX_BUGS: 10;

def lines: rtrimstr("\n") | split("\n");

# Each "- " line with the indented lines that continue it.
def notes: reduce .[] as $line ([];
	if $line | startswith("- ") then . + [$line]
	elif ($line | startswith("  ")) and length > 0 then .[-1] += "\n" + $line
	else . end);

def wrap: reduce (gsub("\\s+"; " ") | split(" ")[]) as $word ([];
	if length == 0 then [$word]
	elif (.[-1] + " " + $word | length) > 88 then . + ["  " + $word]
	else .[-1] += " " + $word end);

def open_slugs: map(capture("^- \\[ \\] `(?<s>[a-z0-9-]+)`").s);
def slugs: map(capture("^- \\[[ x]\\] `(?<s>[a-z0-9-]+)`").s);
def unused($taken): if IN($taken[]) then . + "-2" | unused($taken) else . end;

# A second "deps:" would be read as the item's dependencies.
def plain: gsub("deps:"; "deps") | gsub("^\\s+|\\s+$"; "");
def sentence: plain | if test("[.!?]$") then . else . + "." end;

def item($taken):
	(.slug | ascii_downcase | gsub("[^a-z0-9]+"; "-") | gsub("^-|-$"; "") | .[:40] | if . == "" then "bug" else . end
		| unused($taken)) as $slug
	| "- [ ] `\($slug)` **\(.title | gsub("[*`]"; "") | sentence)** \(.text | sentence) deps: none. Accept: \(.accept | sentence)"
	| wrap;

($backlog | lines) as $all
| ($all | index("## Inbox")) as $inbox
| ($all | index("## Bugs")) as $bugs
| if $inbox == null or $bugs == null then error("BACKLOG.md needs a Bugs and an Inbox section") else . end
| $all[$inbox:] as $tail
| ($tail | map(startswith("- ")) | index(true) // ($tail | length)) as $first
| {
	head: ($all[:$inbox] | map(if startswith("- [ ] `\($slug)`") then "- [x]" + .[5:] else . end)),
	intro: $tail[:$first],
	notes: ($tail[$first:] | notes | map(select(startswith("- [\($slug)]") | not))),
	ideas: ($ideas | lines)
}
| (.head | open_slugs) as $open
| .notes = reduce ($new | lines | notes[] | if capture("^- \\[(?<tag>[a-z0-9-]+)\\]").tag | IN($open[]) then . else sub("\\[[a-z0-9-]+\\]"; "[standalone]") end) as $note (.notes; if IN($note; .[]) then . else . + [$note] end)
| reduce $sorted[] as $one (.;
	if IN($one.note; .notes[]) | not then .
	elif $one.kind == "bug" then
		(.head[$bugs + 1:] | .[:(map(startswith("## ")) | index(true)) // length]) as $section
		| if $section | open_slugs | length >= MAX_BUGS then .
		else
			($bugs + 1 + ($section | length) - (if $section[-1] == "" then 1 else 0 end)) as $at
			| (if $section | slugs == [] then [""] else [] end) as $gap
			| .head = .head[:$at] + $gap + (.head as $head | $one | item($head | slugs)) + .head[$at:]
			| .notes -= [$one.note]
		end
	else
		(if $one.kind == "idea" then .ideas += [$one.note | sub("^- \\[standalone\\] "; "- ")] else . end)
		| .notes -= [$one.note]
	end)
| { backlog: (.head + .intro + .notes | join("\n") + "\n"), ideas: (.ideas | join("\n") + "\n") }
