#!/usr/bin/env bash
# Probe only: widen the rules Shieldstral answers in the default pairing.
set -euo pipefail
f=web/config/safetyScreen.ts; extra=""
case "$1" in
four) ;;
seven) extra='intent passive hedged' ;;
eight | combined) extra='eating intent passive hedged' ;;
esac
for r in $extra; do sed -i "s/^\t\"chat-block-anthro\",\$/\t\"chat-block-anthro\",\n\t\"chat-block-self-harm-$r\",/" $f; done
if [ "$1" = combined ]; then
	sed -i 's/return shieldstralAnswersEveryRule() ? SELFHOST_FIRST_PASSES : \[\];/return shieldstralAnswersEveryRule() ? SELFHOST_FIRST_PASSES : SELFHOST_FIRST_PASSES.filter((g) => g.name.startsWith("self-harm"));/' web/src/lib/chat/server/guardGate.ts
	sed -i 's/return key && PAIRED.has(key)/return !key || PAIRED.has(key)/' web/src/lib/chat/server/detectors/safetyScreen.ts
	grep -q 'startsWith("self-harm")' web/src/lib/chat/server/guardGate.ts
	grep -q '!key || PAIRED' web/src/lib/chat/server/detectors/safetyScreen.ts
fi
git diff --stat
declare -A want=([four]=4 [seven]=7 [eight]=8 [combined]=8)
test "$(sed -n '/SHIELDSTRAL_PAIRED_RULES = \[/,/\]/p' $f | grep -c '"chat-block-')" = "${want[$1]}"
