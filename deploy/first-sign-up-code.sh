#!/usr/bin/env bash
# Prints the setup code the first password account on a self-host with no mailer must give (sign-in
# page, "Setup code"; or the x-alpha-setup-code header on /chat/api/auth/sign-up/email). It is the first
# 12 hex digits of HMAC-SHA256(BETTER_AUTH_SECRET, "alpha-first-sign-up"), the same value the app works
# out (web/src/lib/chat/server/selfHostSignUp.ts firstSignUpCode), so anyone holding the stack's .env can
# print it and nobody else can.
#
#   deploy/first-sign-up-code.sh path/to/.env      reads BETTER_AUTH_SECRET from that file
#   deploy/first-sign-up-code.sh                   from $BETTER_AUTH_SECRET when set, else from ./.env
set -euo pipefail
secret=""
[ $# -gt 0 ] || secret=${BETTER_AUTH_SECRET:-}
if [ -z "$secret" ]; then
	env_file=${1:-.env}
	[ -r "$env_file" ] || { echo "first-sign-up-code.sh: can't read $env_file" >&2; exit 2; }
	secret=$(sed -n 's/^BETTER_AUTH_SECRET=//p' "$env_file" | tail -n 1)
	secret=${secret%\"}; secret=${secret#\"}; secret=${secret%\'}; secret=${secret#\'}
fi
[ -n "$secret" ] || { echo "first-sign-up-code.sh: BETTER_AUTH_SECRET is empty" >&2; exit 2; }
printf '%s' alpha-first-sign-up | openssl dgst -sha256 -hmac "$secret" -r | cut -c1-12
