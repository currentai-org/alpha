#!/usr/bin/env bash
# Rehearses counts.sh on a throwaway Open WebUI: seeds it through the API with seed.py, runs counts.sh against its
# Postgres, and fails unless the output is counts only and the counts match what was seeded. Needs OPEN_WEBUI_URL
# (an empty instance on DATABASE_URL) and DATABASE_URL.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
marker="seedmark$(openssl rand -hex 6)"
fail=0
bad() { echo "FAIL $*"; fail=1; }

wrote=$(python3 "$here/seed.py" "$marker")
echo "seeded: $wrote"
w() { python3 -c 'import json, sys; print(json.loads(sys.argv[1])[sys.argv[2]])' "$wrote" "$1"; }

out=$(bash "$here/counts.sh")
printf '%s\n' "$out"
v() { awk -F'\t' -v k="$1" '$1 == k {print $2}' <<<"$out"; }

# leaks TEXT: why TEXT is not counts only, one reason per line; nothing when it is. No seeded text, title, name,
# email or password may appear (every one of them carries the marker), and every line is a name and a whole number,
# but for the schema revision and the per-model turn counts.
leaks() {
	if grep -qi "$marker" <<<"$1"; then echo "the output holds seeded text: $(grep -ci "$marker" <<<"$1") line(s)"; fi
	if grep -q '@' <<<"$1"; then echo "the output holds an @"; fi
	local odd
	odd=$(grep -vE $'^[a-z0-9_]+\t-?[0-9]+$' <<<"$1" | grep -vE $'^alembic_head\t[0-9a-f,]+$' | grep -vcE $'^turns_30d_model:[^\t]+\t[0-9]+$' || true)
	[ "$odd" = 0 ] || echo "$odd line(s) are not name<TAB>count"
}
found=$(leaks "$out")
[ -z "$found" ] || bad "$found"
# The same check must catch a leak: a copy of the output with one seeded title in it fails.
if [ -n "$(leaks "$out"$'\n'"chat_title"$'\t'"$marker chat 1")" ]; then echo "ok a spliced-in title is caught"; else bad "a spliced-in title was not caught"; fi

# The counts match the seed, so the queries read the tables they name.
expect() { if [ "$(v "$1")" = "$2" ]; then echo "ok $1 = $2"; else bad "$1: want $2, got '$(v "$1")'"; fi; }
expect people "$(w people)"
expect people_active_30d "$(w people)"
expect chats "$(w chats)"
expect folders_rows "$(w folders)"
expect notes_rows "$(w notes)"
expect shared_links_rows "$(w shared)"
expect turns_30d "$(w turns)"
expect people_sending_30d "$(w people)"
expect messages_in_chat_json "$(( $(w turns) * 2 ))"
expect "turns_30d_model:seed-model" "$(w turns)"
if [ "$fail" != 0 ]; then echo "FAIL see above"; exit 1; fi
echo "PASS counts only, and they match the seed"
