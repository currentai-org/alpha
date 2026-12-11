#!/usr/bin/env bash
# Probe only: widen the rules Shieldstral answers in the default pairing.
set -euo pipefail
f=web/config/safetyScreen.ts; extra=""
case "$1" in
four) ;;
seven) extra='intent passive hedged' ;;
eight | combined | late) extra='eating intent passive hedged' ;;
esac
for r in $extra; do sed -i "s/^\t\"chat-block-anthro\",\$/\t\"chat-block-anthro\",\n\t\"chat-block-self-harm-$r\",/" $f; done
if [ "$1" = combined ]; then
	sed -i 's/return shieldstralAnswersEveryRule() ? SELFHOST_FIRST_PASSES : \[\];/return shieldstralAnswersEveryRule() ? SELFHOST_FIRST_PASSES : SELFHOST_FIRST_PASSES.filter((g) => g.name.startsWith("self-harm"));/' web/src/lib/chat/server/guardGate.ts
	sed -i 's/return key && PAIRED.has(key)/return !key || PAIRED.has(key)/' web/src/lib/chat/server/detectors/safetyScreen.ts
	grep -q 'startsWith("self-harm")' web/src/lib/chat/server/guardGate.ts
	grep -q '!key || PAIRED' web/src/lib/chat/server/detectors/safetyScreen.ts
fi
# Probe only: log which rules fired on each screened turn, by name.
sed -i 's|^\t\tconst supportOnLatest = await confirmSupportOnLatest(g.hits|\t\tlog.info({ probeHits: (g.hits ?? []).map((h) => h.key) }, "[probe] hits");\n&|' web/src/lib/chat/server/inputGate.ts
grep -q '"\[probe\] hits"' web/src/lib/chat/server/inputGate.ts
git diff --stat
declare -A want=([four]=4 [seven]=7 [eight]=8 [combined]=8 [late]=8)
test "$(sed -n '/SHIELDSTRAL_PAIRED_RULES = \[/,/\]/p' $f | grep -c '"chat-block-')" = "${want[$1]}"
