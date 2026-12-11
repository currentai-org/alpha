#!/usr/bin/env bash
# Probe only: on top of patch.sh eight.
set -euo pipefail
	# Log-only rules queue after every block rule, and one the deadline left unanswered drops that rule
	# instead of making the whole screen unknown.
	python3 - <<'PY'
p = "web/src/lib/chat/server/guardGate.ts"; s = open(p).read()
old = 'const rules = [...asked.filter((r) => r.tier === "child"), ...asked.filter((r) => r.tier !== "child")];'
new = 'const rules = [...asked.filter((r) => r.tier === "child"), ...asked.filter((r) => r.tier !== "child" && r.action === "block"), ...asked.filter((r) => r.tier !== "child" && r.action !== "block")];'
assert s.count(old) == 1; s = s.replace(old, new)
old = '\t\t\t\tif (o.answer.kind === "unknown") {\n'
new = '\t\t\t\tif (o.answer.kind === "unknown" && rule.action !== "block" && opController.signal.aborted) {\n\t\t\t\t\tlog.info({ probeDropped: rule.key }, "[probe] dropped");\n\t\t\t\t} else if (o.answer.kind === "unknown") {\n'
assert s.count(old) == 1, s.count(old); s = s.replace(old, new)
open(p, "w").write(s)
PY
