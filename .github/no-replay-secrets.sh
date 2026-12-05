#!/usr/bin/env bash
# no-replay-develop.yml's first step: are the sign-in secrets and the host there? Prints base_url= and
# ready=true when they are. When any is missing it names each one and exits 1, so the job goes red: a run
# that signs nobody in has run no scenario, and green would say the suite passed.
# Reads HAS_DB, HAS_AUTH and HAS_TOKEN ("true" when the matching secret is set) and DEVELOP_HOST.
set -uo pipefail
missing=()
[ "${HAS_DB:-}" = true ] || missing+=(ALPHA_DEVELOP_DATABASE_URL)
[ "${HAS_AUTH:-}" = true ] || missing+=(ALPHA_DEVELOP_BETTER_AUTH_SECRET)
[ "${HAS_TOKEN:-}" = true ] || missing+=(ALPHA_DEVELOP_E2E_OTP_BYPASS_TOKEN)
[ -n "${DEVELOP_HOST:-}" ] || missing+=("DEVELOP_HOST (variable)")
if [ "${#missing[@]}" -gt 0 ]; then
	list=$(printf '%s, ' "${missing[@]}")
	echo "::error::not set in the agent-develop environment: ${list%, }. No scenario can sign in, so none ran."
	exit 1
fi
echo "base_url=https://$DEVELOP_HOST"
echo "ready=true"
