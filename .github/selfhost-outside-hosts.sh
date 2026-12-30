#!/usr/bin/env bash
# Lists the outside hosts a self-host stack's web container has asked for since it booted, and fails when one
# belongs to a service that only the hosted edition uses. The stack must run with
# .github/selfhost-outside-hosts.compose.yaml in COMPOSE_FILE. Run from selfhost/ after the steps that use the
# stack, so the list covers what they did.
set -euo pipefail

# Analytics, hosting, database and mail vendors, our own site, and Hugging Face, which a self-host reaches from
# web only when its operator names an endpoint there.
hosted='(^|\.)(posthog\.com|axiom\.co|vercel\.(com|app|sh)|vercel-(insights|scripts|storage|dns)\.com|neon\.(tech|build)|resend\.(com|dev)|aipotluck\.org|huggingface\.co)$'
# Asked for here only. If it is missing from the log, the resolver is not in web's path and an empty list
# would prove nothing.
probe=outside-hosts-probe.example.org

docker compose --profile local exec -T web node -e \
  "require('node:dns').lookup(process.argv[1], () => process.exit(0))" "$probe"
sleep 2
# A CoreDNS line holds: "A IN name.example. udp 45 false 512"
names=$(docker compose --profile local logs --no-color --no-log-prefix outside-dns 2>&1 |
  { grep -oE '"[A-Z0-9]+ IN [^ ]+' || true; } | awk '{print tolower($3)}' | sed 's/\.$//' | sort -u)

if ! grep -qxF "$probe" <<< "$names"; then
  echo "OUTSIDE HOSTS FAIL: the resolver never saw $probe, so its log does not cover web"
  exit 1
fi
# With the resolver's search domains the probe is asked for as <probe>.<domain> too.
names=$(grep -v "^${probe//./\\.}" <<< "$names" || true)
echo "outside hosts web asked for: $(grep -c . <<< "$names" || true)"
[ -z "$names" ] || printf '%s\n' "$names"
if found=$(grep -E "$hosted" <<< "$names"); then
  echo "OUTSIDE HOSTS FAIL: a self-host asked for a hosted service: $(paste -sd ' ' <<< "$found")"
  exit 1
fi
echo "OUTSIDE HOSTS PASS: none belongs to a hosted service"
