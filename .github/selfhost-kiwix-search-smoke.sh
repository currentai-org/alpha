#!/usr/bin/env bash
# Wikipedia search from a local Kiwix archive (selfhost/README.md, "Fully local"). Run from selfhost/ on a
# stack up with --profile kiwix, a Wikipedia ZIM in KIWIX_ZIM_DIR, and KIWIX_URL, KIWIX_BOOK and
# KIWIX_PUBLIC_URL in .env. The offline job runs it with the internet cut.
#
#   1. kiwix-serve full-text searches the archive web names (KIWIX_BOOK), asked from inside web.
#   2. A guest turn with web search "always" cites an article from that archive, linked on
#      KIWIX_PUBLIC_URL, so search went to the archive and its source reached the answer.
#   3. That citation also carries the public Wikipedia page the archive copies (canonicalUrl).
#
# Prints one ok/KIWIX FAIL line per check and KIWIX PASS last; exits non-zero on any failure.
set -euo pipefail

BASE="${SMOKE_BASE:-http://localhost:${PORT:-3000}}"
QUESTION="${KIWIX_QUESTION:-Search the web: where is the Eiffel Tower?}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
jar="$tmp/jar"
fail() { echo "KIWIX FAIL: $*" >&2; exit 1; }
in_web() { docker compose exec -T web node -e "$@"; }

read -r url book public < <(in_web 'console.log(process.env.KIWIX_URL || "-", process.env.KIWIX_BOOK || "-", process.env.KIWIX_PUBLIC_URL || "-")')
[ "$url" != - ] && [ "$book" != - ] || fail "web has no KIWIX_URL or KIWIX_BOOK"
[ "$public" != - ] || public=$url
echo "ok   web searches Wikipedia on $url, archive $book, citations on $public"

hits=$(in_web '
fetch(process.argv[1] + "/search?" + new URLSearchParams({ "books.name": process.argv[2], pattern: "Eiffel Tower", format: "xml" }), { signal: AbortSignal.timeout(20000) })
  .then(async (r) => { const t = await r.text(); console.log(r.status + " " + (t.match(/<item>/g) || []).length); })
  .catch((e) => console.log("error " + (e.cause?.code ?? e.name)))' "${url%/}" "$book")
case "$hits" in "200 0" | error* | [!2]*) fail "kiwix-serve search answered: $hits" ;; esac
echo "ok   kiwix-serve full-text search of $book answered ${hits#200 } result(s)"
for pattern in "where is the Eiffel Tower" "Eiffel Tower location" "Search the web: where is the Eiffel Tower?"; do
	n=$(in_web '
fetch(process.argv[1] + "/search?" + new URLSearchParams({ "books.name": process.argv[2], pattern: process.argv[3], format: "xml" }), { signal: AbortSignal.timeout(20000) })
  .then(async (r) => { const t = await r.text(); console.log(r.status + " " + (t.match(/<item>/g) || []).length); })
  .catch((e) => console.log("error " + (e.cause?.code ?? e.name)))' "${url%/}" "$book" "$pattern")
	echo "note kiwix-serve pattern \"$pattern\": $n"
done

model=$(curl -sf --max-time 20 "$BASE/api/models" | jq -r '.[0].id // .[0].name // empty') || fail "GET /api/models failed"
cid=$(curl -sf --max-time 20 -c "$jar" -b "$jar" -H "origin: $BASE" -H 'content-type: application/json' \
	-d "{\"model\":\"$model\"}" "$BASE/conversation" | jq -r '.conversationId // empty') || fail "POST /conversation failed"
[ -n "$cid" ] || fail "no conversationId"
data=$(jq -cn --arg id "$(cat /proc/sys/kernel/random/uuid)" --arg q "$QUESTION" \
	'{inputs:$q, id:$id, is_retry:false, webSearchMode:"always"}')
curl -sN --max-time "${SMOKE_TURN_TIMEOUT:-300}" -c "$jar" -b "$jar" -H "origin: $BASE" \
	-F "data=$data" "$BASE/conversation/$cid" > "$tmp/turn" || fail "turn request failed (curl exit $?)"
echo "ok   turn finished for conversation $cid ($(wc -c < "$tmp/turn") bytes streamed)"
retrieval=$(docker compose logs --no-color --no-log-prefix web 2>&1 | grep '\[retrieval\] timing' | tail -n 1 || true)
docker compose logs --no-color --no-log-prefix web 2>&1 | grep -E '\[search\] Kiwix' | tail -n 3 | sed 's/^/note /' || true
[ -n "$retrieval" ] && echo "note retrieval $(jq -c '{groundedWeb, sources, webMs}' <<<"$retrieval" 2>/dev/null || echo unparsed)"
cited=$(grep -oE "${public%/}/content/$book/[^\"\\\\]+" "$tmp/turn" | sort -u | head -n 3 || true)
[ -n "$cited" ] || { head -c 1500 "$tmp/turn" >&2; fail "no source from the archive ($public/content/$book/...) is among the turn's sources"; }
echo "ok   the turn cites the archive: $(tr '\n' ' ' <<<"$cited")"
# The archive says which wiki it copies (its Source metadata), so each such citation also names that page.
public_page=$(grep -oE '"canonicalUrl":"https://[a-z.]+wikipedia\.org/wiki/[^"]+"' "$tmp/turn" | sort -u | head -n 1 || true)
[ -n "$public_page" ] || fail "no archive citation carries the public Wikipedia page it copies (canonicalUrl)"
echo "ok   the citation also names the public page: ${public_page#*:}"
echo "KIWIX PASS"
