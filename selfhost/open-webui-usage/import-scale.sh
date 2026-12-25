#!/usr/bin/env bash
# The importer on a real Open WebUI, scaled: seeds it through its API (seed.py --rich), copies the seeded people
# until there are about SCALE_USERS of them (scale.sql), and imports it into Alpha twice. Fails unless both runs
# report parity, the first run read every row Postgres holds in the tables it reads and stored every folder,
# memory, note and share link, and the second run wrote nothing. Records each run's wall time and peak memory in the job summary.
#
# Needs OPEN_WEBUI_URL (an empty Open WebUI whose DATA_DIR is $RUNNER_TEMP/owui-data), OWUI_DATABASE_URL (its
# Postgres), DATABASE_URL (a migrated, empty Alpha database), CUSTODIAL_STORAGE_BACKEND=local and SCALE_USERS.
# No model provider is configured here, so the conversations are stored under a named model (--model).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
out="${RUNNER_TEMP:-/tmp}/import-scale"
data="${RUNNER_TEMP:-/tmp}/owui-data"
summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
mkdir -p "$out"
export CUSTODIAL_LOCAL_DIR="$out/custodial"
mkdir -p "$CUSTODIAL_LOCAL_DIR"
fail=0
bad() { echo "FAIL $*"; fail=1; }
q() { psql "$OWUI_DATABASE_URL" -Atc "$1"; }

marker="scalemark$(openssl rand -hex 6)"
python3 "$here/seed.py" "$marker" --rich | tee "$out/seeded.json"

start=$(date +%s)
psql "$OWUI_DATABASE_URL" -v users="$SCALE_USERS" -f "$here/scale.sql" | tee "$out/scaled.txt"
echo "scale.sql took $(( $(date +%s) - start ))s"

# The uploads Open WebUI wrote are root's; the importer reads them as the runner.
sudo chmod -R a+rX "$data"

users=$(q 'SELECT count(*) FROM "user"')
chats=$(q 'SELECT count(*) FROM chat')
rows=$(q 'SELECT count(*) FROM chat_message')
files=$(q 'SELECT count(*) FROM file')
tags=$(q 'SELECT count(*) FROM tag')
folders=$(q 'SELECT count(*) FROM folder')
memories=$(q 'SELECT count(*) FROM memory')
notes=$(q 'SELECT count(*) FROM note')
shares=$(q 'SELECT count(*) FROM shared_chat')
echo "source: $users users, $chats chats, $rows message rows, $files files, $tags tags, $folders folders, $memories memories, $notes notes, $shares shares"

run() {
	local n=$1 code=0
	(cd "$root/web" && /usr/bin/time -v -o "$out/time$n.txt" \
		pnpm import:open-webui "$OWUI_DATABASE_URL" --data-dir "$data" --model scale-run > "$out/report$n.txt" 2>&1) || code=$?
	echo "$code" > "$out/exit$n.txt"
	echo "run $n: exit $code"
	tail -n 5 "$out/report$n.txt"
}
run 1
run 2

# A report's per-person lines summed: field `want` of the "label:" lines, e.g. imported on conversations lines.
sum() { awk -v label="$2" -v want="$3" '
	$1 == label ":" { for (i = 2; i <= NF; i++) { v = $i; gsub(",", "", v); if ($(i + 1) ~ "^" want ",?$") s += v } }
	END { print s + 0 }' "$1"; }

for n in 1 2; do
	[ "$(cat "$out/exit$n.txt")" = 0 ] || bad "run $n exited $(cat "$out/exit$n.txt")"
	grep -qx 'parity: OK' "$out/report$n.txt" || bad "run $n did not report parity: OK"
done
total=$(grep '^total:' "$out/report1.txt" || true)
echo "run 1 $total"
[[ "$total" == "total: $users users, $chats conversations in,"* ]] || bad "run 1 read other than $users users and $chats chats"
[ "$(sum "$out/report1.txt" files in)" = "$files" ] || bad "run 1 read $(sum "$out/report1.txt" files in) files, the source holds $files"
[ "$(sum "$out/report1.txt" tags in)" = "$tags" ] || bad "run 1 read $(sum "$out/report1.txt" tags in) tags, the source holds $tags"
# Folders, memories, notes and share links: run 1 reads and stores every one the source holds, and run 2
# changes none of them.
for kind in folders memories notes shares; do
	want=${!kind}
	[ "$want" -gt 0 ] || bad "the seeded source holds no $kind, so this run proves nothing about them"
	[ "$(sum "$out/report1.txt" "$kind" in)" = "$want" ] || bad "run 1 read $(sum "$out/report1.txt" "$kind" in) $kind, the source holds $want"
	[ "$(sum "$out/report1.txt" "$kind" stored)" = "$want" ] || bad "run 1 stored $(sum "$out/report1.txt" "$kind" stored) $kind of $want"
	[ "$(sum "$out/report2.txt" "$kind" updated)" = 0 ] || bad "run 2 updated $(sum "$out/report2.txt" "$kind" updated) $kind; nothing changed at the source"
done
changed=$(( $(sum "$out/report2.txt" conversations imported) + $(sum "$out/report2.txt" conversations updated) + $(sum "$out/report2.txt" files imported) ))
[ "$changed" = 0 ] || bad "run 2 wrote $changed conversations or files; a second import of the same source must write nothing"

metric() { sed -n "s/^[[:space:]]*$2: //p" "$out/time$1.txt"; }
{
	echo "### Open WebUI 0.12.5 import at $SCALE_USERS people"
	echo
	echo "source: $users people, $chats chats, $rows message rows, $files files, $tags tags, $folders folders, $memories memories, $notes notes, $shares shares"
	echo
	echo "| run | exit | wall | peak RSS (KB) | conversations imported | unchanged |"
	echo "| --- | --- | --- | --- | --- | --- |"
	for n in 1 2; do
		echo "| $n | $(cat "$out/exit$n.txt") | $(metric $n 'Elapsed (wall clock) time (h:mm:ss or m:ss)') | $(metric $n 'Maximum resident set size (kbytes)') | $(sum "$out/report$n.txt" conversations imported) | $(sum "$out/report$n.txt" conversations unchanged) |"
	done
	echo
	echo "run 1 $total"
} >> "$summary"

if [ "$fail" != 0 ]; then echo "FAIL see above"; exit 1; fi
echo "PASS both imports report parity, run 1 read and stored every row, folders, memories, notes and shares included, run 2 wrote nothing"
