#!/usr/bin/env bash
# Probe only: time the screen for <label>, idle then with the chat model kept busy.
set -uo pipefail
v=$1
dc() { (cd selfhost && docker compose --profile local --profile safety "$@"); }
measure() {
	local name=$1 turns=$2 since
	since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
	SAFETY_OUT="../smoke-logs/$v-$name" SAFETY_BENIGN_REPEAT=$turns .github/selfhost-safety-smoke.sh 2>&1 | grep -E '^SAFETY ordinary' | sed "s/^/PROBE $v $name /" || true
	dc logs --no-color --no-log-prefix --since "$since" web \
		| jq -Rrc 'fromjson? | select((.message // .msg) == "[moderation] pre-model screen timing") | {gateMs, guardStatus}' \
		| jq -rs --arg n "$v $name" 'map(.gateMs) as $m | ($m | sort) as $s | ($s|length) as $c | "PROBE \($n) screens \($c) p50 \($s[(($c-1)*0.5|floor)]) p95 \($s[(($c-1)*0.95|floor)]) max \($s[-1]) status \(group_by(.guardStatus)|map("\(.[0].guardStatus)=\(length)")|join(" "))"'
	dc logs --no-color --no-log-prefix --since "$since" web | jq -Rrc 'fromjson? | select((.message // .msg) == "[probe] dropped") | .probeDropped' | sort | uniq -c | sed "s/^/PROBE $v $name dropped /" || true
}
measure idle 20
ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(dc ps -q llama)")
bash .github/probe/busy.sh "$ip" & busy=$!
sleep 5
measure busy 12
kill $busy
