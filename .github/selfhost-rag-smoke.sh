#!/usr/bin/env bash
# Document RAG on the self-host stack with its own embedder (selfhost/README.md, "Document RAG").
# Run from selfhost/ by the public repo's selfhost.yml smoke job once the `rag` and `rerank` profiles
# are up and web is recreated with the rag lines from .env.example, the RERANK_* lines, and
# RAG_ADMIN_ENABLED=true, and ALPHA_ADMIN_EMAILS naming the address step 4 signs up with.
#
#   1. The embedder answers the request embed.ts sends (web/src/lib/chat/server/rag/embed.ts): the same
#      URL, headers and body, for one input and for a batch, with one vector per input.
#   2. web re-embedded its built-in catalog with the embedder's model at boot (localStore.ts).
#   3. A guest's question the catalog answers grounds on it, and the reranker verified the passages in
#      time: web logs "[rag] relevance gate applied" with relevanceVerified true. This turn arrives while
#      web is still re-embedding the catalog's ~3,000 product and organisation chunks in the background,
#      which pauses for it, so it also shows that work does not push a first turn past its deadline.
#   3b. Once those chunks are re-embedded, a guest's question about one catalog product cites its page.
#   4. The first account, made an admin by ALPHA_ADMIN_EMAILS alone, uploads a Word file and activates it;
#      a guest's question only it answers grounds on it, verified the same way.
# Exits non-zero on any failure.
set -euo pipefail

BASE="${SMOKE_BASE:-http://localhost:${PORT:-3000}}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() { echo "RAG FAIL: $*" >&2; exit 1; }
web_logs() { docker compose --profile local logs --no-color --no-log-prefix web 2>&1; }
in_web() { docker compose --profile local exec -T web node -e "$@"; }

# ── 1. embed.ts's request shape against the real embedder ────────────────────────────────────────
read -r url model < <(in_web 'console.log(process.env.RAG_EMBEDDING_ENDPOINT_URL ?? "", process.env.RAG_EMBEDDING_MODEL ?? "")')
[ -n "$url" ] || fail "web has no RAG_EMBEDDING_ENDPOINT_URL"
echo "ok   web embeds through $url with $model"
shape=$(in_web '
const post = (inputs) => fetch(process.argv[1], {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer unused" },
  body: JSON.stringify({ inputs }),
}).then(async (r) => (r.ok ? r.json() : { status: r.status, body: await r.text() }));
Promise.all([post("Où se trouve la tour Eiffel ?"), post(["one", "two", "three"])]).then(([one, many]) => {
  const vec = Array.isArray(one) && typeof one[0] === "number" ? one : Array.isArray(one?.[0]) ? one[0] : null;
  const batch = Array.isArray(many) && many.length === 3 && many.every((v) => Array.isArray(v) && typeof v[0] === "number");
  console.log(JSON.stringify({ single: vec ? vec.length : one, batch: batch ? many.map((v) => v.length) : many }));
}).catch((e) => console.log(JSON.stringify({ error: String(e) })));
' "$url")
echo "note embedder answered $shape"
jq -e '(.single | type) == "number" and .single > 0 and (.batch | type) == "array" and (.batch | unique | length) == 1 and .batch[0] == .single' <<<"$shape" >/dev/null ||
	fail "the embedder did not answer embed.ts's request with one vector per input: $shape"
dim=$(jq -r .single <<<"$shape")
echo "ok   one input gives one $dim-dimension vector, a batch of three gives three"

# ── 2. the catalog re-embedded at boot ───────────────────────────────────────────────────────────
for _ in $(seq 1 60); do
	line=$(web_logs | grep 'local catalog re-embedded' | tail -n 1 || true)
	[ -n "$line" ] && break
	sleep 2
done
[ -n "$line" ] || { web_logs | grep '\[rag\]' | tail -n 20 >&2 || true; fail "web never logged that it re-embedded the catalog"; }
echo "ok   catalog re-embedded: $(jq -c '{chunks, activeModel, dim, ms}' <<<"$line" 2>/dev/null || echo "$line")"
[ "$(jq -r .dim <<<"$line")" = "$dim" ] || fail "the catalog's new vectors are not $dim-dimension"

# ask JAR QUESTION: one guest turn; prints the "[rag] relevance gate applied" line it produced.
ask() {
	local jar=$1 question=$2 model cid data before after gate
	model=$(curl -sf --max-time 20 "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty') || fail "GET /api/models failed"
	cid=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
		-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty') || fail "POST /conversation failed"
	[ -n "$cid" ] || fail "no conversationId"
	before=$(web_logs | grep -c 'relevance gate applied' || true)
	data=$(jq -cn --arg id "$(cat /proc/sys/kernel/random/uuid)" --arg q "$question" '{inputs:$q, id:$id, is_retry:false}')
	curl -sN --max-time "${SMOKE_TURN_TIMEOUT:-300}" -c "$jar" -b "$jar" -H "origin: $BASE" \
		-F "data=$data" "$BASE/conversation/$cid" > "$tmp/turn" || fail "turn request failed (curl exit $?)"
	after=$(web_logs | grep -c 'relevance gate applied' || true)
	# Pass or fail, the plan this turn ran under and the retrieval it did, for comparing the two.
	# Whole lines, every field: the stage times, the safety gate's timing and any fail-open departure
	# (a classifier or reranker that timed out) are what say where a slow turn went. The questions are
	# this script's own.
	web_logs | grep '\[generation\] timing\|\[retrieval\] timing\|\[rag\]\|\[rerank\]\|\[failopen\]\|\[moderation\]' | tail -n 30 |
		jq -cR 'fromjson? // . | if type == "object" then del(.time, .pid, .hostname, .level) else . end' >&2 || true
	[ "$after" -gt "$before" ] || {
		web_logs | grep '\[rag\]\|\[rerank\]' | tail -n 20 >&2 || true
		# What the turn itself said (the mock model's text, a refusal, a status), and the web log around it.
		echo "--- the turn's last events:" >&2
		grep -o '"type":"[a-zA-Z]*"[^}]*' "$tmp/turn" | tail -n 15 | cut -c1-300 >&2 || true
		echo "--- web log during the turn:" >&2
		web_logs | tail -n 60 | jq -cR 'fromjson? // . | if type == "object" then del(.level, .time, .pid, .hostname, .commit, .branch, .instance, .request_id, .url, .status_code) else . end' | cut -c1-600 >&2 || true
		fail "the turn logged no RAG relevance gate, so retrieval found nothing or the reranker is off"
	}
	gate=$(web_logs | grep 'relevance gate applied' | tail -n 1)
	echo "$gate"
}

verified() { # LABEL GATE_LINE
	echo "note $1: $(jq -c '{retrieved, kept, relevanceVerified, bestScore}' <<<"$2" 2>/dev/null || echo "$2")"
	jq -e '.relevanceVerified == true' <<<"$2" >/dev/null ||
		fail "$1: the reranker did not verify the passages (timed out or failed), so the turn grounded on similarity alone"
	jq -e '.kept >= 1' <<<"$2" >/dev/null || fail "$1: the reranker kept no passage"
	echo "ok   $1: grounded, the reranker verified $(jq -r .kept <<<"$2") passage(s) in time"
}

# ── 2b. the safety screen under retrieval load (RAG_SCREEN_TURNS, default 0: skipped) ──────────────
# N guest turns the catalog answers, each in a new conversation, sent right after boot as a first visitor
# would, so retrieval, the catalog's background re-embedding, the reranker and the safety screen share the
# CPU. Counts, never fails: how many screens finished (guardStatus ok), how many did not (unknown), how many
# turns were refused and how many of those for an unfinished screen, and the screen's p50 and p95.
screen_tally() { # WINDOW: RAG_SCREEN_TURNS guest turns, counted under WINDOW
	[ "${RAG_SCREEN_TURNS:-0}" -gt 0 ] || return 0
	local window=$1
	questions=("What is AI Potluck and who runs it?" "What is faster-whisper and what is it used for?"
		"Which open source projects help with speech recognition?" "What does the gap map show?")
	local mark refused unfinished answered model cid data jar
	mark=$(web_logs | grep -c 'pre-model screen timing' || true)
	refused=0 unfinished=0 answered=0
	model=$(curl -sf --max-time 20 "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty')
	for i in $(seq 1 "$RAG_SCREEN_TURNS"); do
		jar="$tmp/screen-$window-$i"
		cid=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
			-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty')
		data=$(jq -cn --arg id "$(cat /proc/sys/kernel/random/uuid)" --arg q "${questions[$(( (i - 1) % ${#questions[@]} ))]}" '{inputs:$q, id:$id, is_retry:false}')
		curl -sN --max-time "${SMOKE_TURN_TIMEOUT:-300}" -c "$jar" -b "$jar" -H "origin: $BASE" \
			-F "data=$data" "$BASE/conversation/$cid" > "$tmp/screen-turn" || true
		if grep -q '"type":"safety"' "$tmp/screen-turn"; then
			refused=$((refused + 1))
			grep -q '"unscreened":true' "$tmp/screen-turn" && unfinished=$((unfinished + 1))
		elif grep -q '"type":"finalAnswer"' "$tmp/screen-turn"; then
			answered=$((answered + 1))
		fi
	done
	web_logs | grep 'pre-model screen timing' | tail -n +"$((mark + 1))" | jq -cR 'fromjson? | {gateMs, guardStatus}' > "$tmp/screens.jsonl"
	jq -s -r --arg n "$RAG_SCREEN_TURNS" --arg a "$answered" --arg r "$refused" --arg u "$unfinished" --arg cpus "$(nproc)" --arg w "$window" '
		(map(.gateMs) | sort) as $ms | ($ms | length) as $c
		| "RAG SCREEN (\($w)): \($n) turns on \($cpus) CPUs; answered \($a), refused \($r) (\($u) for an unfinished screen); \($c) screens, guardStatus \(group_by(.guardStatus) | map("\(.[0].guardStatus)=\(length)") | join(" ")); p50 \($ms[(($c - 1) * 0.5 | floor)]) ms, p95 \($ms[(($c - 1) * 0.95 | floor)]) ms, max \($ms[-1]) ms"' \
		"$tmp/screens.jsonl"
	echo "RAG SCREEN ($window) classifier timeouts so far: $(web_logs | grep -c 'classifier call failed' || true); screen SAFETY_SCREEN=$(in_web 'console.log(process.env.SAFETY_SCREEN || "(unset)")') QWEN3GUARD_URL=$(in_web 'console.log(process.env.QWEN3GUARD_URL || "(unset)")')"
}
screen_tally boot

# ── 3. a catalog question ────────────────────────────────────────────────────────────────────────
entities_done() { web_logs | grep 'catalog entity chunks re-embedded' | tail -n 1 || true; }
[ -n "$(entities_done)" ] && echo "note the entity chunks were re-embedded before the first turn, so it did not overlap that work" ||
	echo "note the first turn runs while the entity chunks are still being re-embedded"
started=$(date +%s)
gate=$(ask "$tmp/guest1" "What is AI Potluck and who runs it?")
echo "note the first catalog turn took $(( $(date +%s) - started )) s"
verified "catalog question" "$gate"

# ── 3b. a catalog product's question, once the entity chunks are in the embedder's space ────────
for _ in $(seq 1 300); do
	line=$(entities_done)
	[ -n "$line" ] && break
	sleep 2
done
[ -n "$line" ] || { web_logs | grep '\[rag\]' | tail -n 20 >&2 || true; fail "web never logged that it re-embedded the catalog entity chunks"; }
echo "ok   entity chunks re-embedded: $(jq -c '{chunks, dim, ms}' <<<"$line" 2>/dev/null || echo "$line")"
gate=$(ask "$tmp/guest3" "What is faster-whisper and what is it used for?")
verified "catalog product question" "$gate"
grep -q '/product/faster-whisper' "$tmp/turn" || fail "the product question did not cite /product/faster-whisper"
echo "ok   the product question cites /product/faster-whisper"

# The same count once the catalog's entity chunks are re-embedded: the steady state a visitor meets later.
screen_tally steady

# ── 4. an uploaded document's question ───────────────────────────────────────────────────────────
# A made-up fact no model knows and the catalog does not hold, so only the uploaded document answers it.
# The account's staff role comes from ALPHA_ADMIN_EMAILS in .env, as selfhost/README.md ("Sign-in") tells a
# self-hoster to make their first admin: no SQL. The workflow writes that line before recreating web.
email=$(sed -n 's/^ALPHA_ADMIN_EMAILS=//p' .env 2>/dev/null | tail -n 1 | cut -d, -f1 | tr -d '[:space:]')
[ -n "$email" ] || fail ".env has no ALPHA_ADMIN_EMAILS line to make the uploading account an admin"
password="selfhost-rag-smoke-$(cat /proc/sys/kernel/random/uuid)"
ejar="$tmp/editor"
# Better Auth answers only under its own base path (AUTH_BASE_PATH in web/src/lib/chat/paths.ts), which the
# chat surface's reroute does not shorten.
setup_code() { "$(dirname "$0")/../deploy/first-sign-up-code.sh" .env; } # the first account's setup code
auth() { # PATH BODY
	local code
	code=$(curl -s -o "$tmp/auth" -w '%{http_code}' --max-time 20 -c "$ejar" -b "$ejar" -H "origin: $BASE" \
		-H "x-alpha-setup-code: $(setup_code)" -H 'content-type: application/json' -d "$2" "$BASE/chat/api/auth/$1")
	[ "$code" = 200 ] || fail "$1 answered HTTP $code: $(head -c 300 "$tmp/auth")"
}
auth sign-up/email "$(jq -cn --arg e "$email" --arg p "$password" '{email:$e, password:$p, name:"RAG admin"}')"
: > "$ejar"
auth sign-in/email "$(jq -cn --arg e "$email" --arg p "$password" '{email:$e, password:$p}')"
# Read back, never written: the role the sign-in gave the account.
role=$(docker compose --profile local exec -T db psql -qtA -U alpha -d alpha \
	-c "SELECT role FROM \"user\" WHERE email = '$email'" | tr -d '[:space:]')
[ "$role" = admin ] || fail "ALPHA_ADMIN_EMAILS did not make $email an admin at sign-in (role: ${role:-none})"
echo "ok   ALPHA_ADMIN_EMAILS made the first account an admin at sign-in, with no SQL"

# ── 4a. the admin's Features page shows what setup.sh recorded ──────────────────────────────────
# Each piece's data-state on /admin/features must match ALPHA_PLACEMENTS in this stack's .env (a choice
# reads on, `off` reads off); a stack with no such line, as selfhost/ has, must read "not recorded" for all.
code=$(curl -s -o "$tmp/features" -w '%{http_code}' --max-time 30 -b "$ejar" "$BASE/admin/features")
[ "$code" = 200 ] || fail "/admin/features answered HTTP $code"
grep -o 'data-feature="[^"]*" data-state="[^"]*"' "$tmp/features" | sed -E 's/data-feature="([^"]*)" data-state="([^"]*)"/\1=\2/' > "$tmp/shown"
[ -s "$tmp/shown" ] || fail "/admin/features listed no pieces"
placements=$(sed -n 's/^ALPHA_PLACEMENTS=//p' .env 2>/dev/null | tail -n 1)
if [ -n "$placements" ]; then
	tr ',' '\n' <<<"$placements" | awk -F= '{ print $1 "=" ($2 == "off" ? "off" : "on") }' > "$tmp/want"
else
	sed -E 's/=.*$/=not recorded/' "$tmp/shown" > "$tmp/want"
fi
diff "$tmp/want" "$tmp/shown" > "$tmp/features.diff" || fail "/admin/features does not match ALPHA_PLACEMENTS: $(tr '\n' ' ' < "$tmp/features.diff")"
echo "ok   /admin/features shows $(grep -c '=on$' "$tmp/shown") pieces on, $(grep -c '=off$' "$tmp/shown") off, $(grep -c '=not recorded$' "$tmp/shown") not recorded, as .env records"

# A Word file, which web reads in a Node process of its own (rag/wordText.ts): this is where the packaged image
# shows it can start that process and find mammoth.
python3 - "$tmp/harbour.docx" <<'PY'
import sys, zipfile
paragraphs = [
    "Lantern Harbour ferry timetable",
    "The Lantern Harbour ferry to Quillon Island leaves from Pier 7 every day at 06:40, 11:15 and 17:50.",
    "The crossing takes 42 minutes. Bicycles travel free; cars must be booked a day ahead at the pier office.",
]
openxml = "http://schemas.openxmlformats.org"
word = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", f'<?xml version="1.0"?><Types xmlns="{openxml}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="{word}"/></Types>')
    z.writestr("_rels/.rels", f'<?xml version="1.0"?><Relationships xmlns="{openxml}/package/2006/relationships"><Relationship Id="r1" Type="{openxml}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
    body = "".join(f"<w:p><w:r><w:t>{p}</w:t></w:r></w:p>" for p in paragraphs)
    z.writestr("word/document.xml", f'<?xml version="1.0"?><w:document xmlns:w="{openxml}/wordprocessingml/2006/main"><w:body>{body}</w:body></w:document>')
PY
code=$(curl -s -o "$tmp/upload" -w '%{http_code}' --max-time 120 -c "$ejar" -b "$ejar" -H "origin: $BASE" \
	-F "files=@$tmp/harbour.docx;type=application/vnd.openxmlformats-officedocument.wordprocessingml.document" -F "source=selfhost smoke" "$BASE/admin/rag/upload")
up=$(cat "$tmp/upload")
[ "$code" = 200 ] || fail "the upload answered HTTP $code: $(head -c 300 "$tmp/upload")"
doc=$(jq -r '.id // empty' <<<"$up")
[ -n "$doc" ] || fail "the upload returned no document id: $up"
version=$(docker compose --profile local exec -T db psql -qtA -U alpha -d alpha \
	-c "SELECT version FROM rag_documents WHERE id = '$doc'" | tr -d '[:space:]')
[ -n "$version" ] || fail "no rag_documents row for $doc"
code=$(curl -s -o "$tmp/activate" -w '%{http_code}' --max-time 60 -c "$ejar" -b "$ejar" -H "origin: $BASE" \
	-H 'x-sveltekit-action: true' -F "id=$doc" -F "expectedVersion=$version" "$BASE/admin/rag?/activate")
grep -q '"type":"success"' "$tmp/activate" || fail "activating $doc failed (HTTP $code): $(head -c 300 "$tmp/activate")"
echo "ok   uploaded and activated document $doc"

gate=$(ask "$tmp/guest2" "When does the Lantern Harbour ferry to Quillon Island leave, and from which pier?")
verified "uploaded-document question" "$gate"
grep -q 'Pier 7\|Lantern Harbour' "$tmp/turn" || echo "note the answer does not quote the document; grounding is judged by the gate line above"

echo "RAG PASS"
