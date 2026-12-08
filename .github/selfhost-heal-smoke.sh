#!/usr/bin/env bash
# The `heal` watcher restarts an unhealthy container through its socket proxy, and every service caps its log,
# on both stacks (selfhost/compose.yaml, then deploy/compose.yaml). For each, it starts only db, heal-proxy and
# heal, and fails unless:
#   - every service in the rendered file, under every profile, sets a json-file log with max-size and max-file,
#     and every container it started runs with that log config;
#   - heal-proxy answers /_ping and refuses a container create (so the watcher's proxy is not a general one);
#   - after db's socket file is removed, which fails pg_isready (db's health check) while postgres and its
#     container keep running, db turns unhealthy, heal logs that it restarted it, and db comes back healthy
#     with a new start time. No compose command and no `docker restart` from here touches db.
#
#   .github/selfhost-heal-smoke.sh   # from the repository root, on a throwaway Linux host with Docker
#
# Budget: about 5 minutes on a GitHub-hosted runner. The wait for db to turn unhealthy is its health check's own
# (20 retries 3 s apart, about a minute), and each stack gets 240 s for the whole wedge and restart.
# Prints `ok`, `FAIL` and the watcher's own log lines, then `HEAL SMOKE PASS` or `HEAL SMOKE FAIL`.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
probe=busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
work=$(mktemp -d)
fail=0
current=""
cleanup() {
	if [ -n "$current" ]; then
		(cd "$root/$current" && docker compose -p "alpha-heal-$current" down -v > /dev/null 2>&1) || true
		rm -f "$root/$current/.env"
	fi
	rm -rf "$work"
}
trap cleanup EXIT
bad() { echo "FAIL $*"; fail=1; }

docker pull -q "$probe" > /dev/null

one_stack() {
	local stack=$1 project="alpha-heal-$1"
	cd "$root/$stack"
	[ ! -e .env ] || { echo "HEAL SMOKE SETUP FAIL: $stack/.env exists; run this on a throwaway checkout"; exit 2; }
	# env_file names .env, and every `:?` value must be set for compose to render; nothing here starts web.
	: > .env
	current=$stack
	local stubs
	mapfile -t stubs < <(grep -ohE '\$\{[A-Z_]+:\?' compose.yaml | sort -u | sed 's/^\${//;s/:?$/=unused-by-this-check/')
	export "${stubs[@]}"
	compose() { docker compose -p "$project" "$@"; }

	# Every service's log, read from the file rendered with every profile on.
	compose --profile '*' config --format json > "$work/$stack.json"
	local uncapped
	uncapped=$(jq -r '.services | to_entries[] | select((.value.logging.driver // "") != "json-file"
		or (.value.logging.options["max-size"] // "") == "" or (.value.logging.options["max-file"] // "") == "") | .key' "$work/$stack.json")
	if [ -n "$uncapped" ]; then bad "$stack: services with no capped json-file log: $(echo "$uncapped" | tr '\n' ' ')"; else
		echo "ok   $stack: all $(jq '.services | length' "$work/$stack.json") services set a json-file log with max-size and max-file"
	fi

	compose up -d --wait --wait-timeout 180 db heal || { echo "HEAL SMOKE SETUP FAIL: $stack's db and heal did not start"; compose logs --no-color; exit 2; }
	local id name
	for id in $(compose ps -q); do
		name=$(docker inspect -f '{{.Name}}' "$id")
		local cfg
		cfg=$(docker inspect -f '{{.HostConfig.LogConfig.Type}} max-size={{index .HostConfig.LogConfig.Config "max-size"}} max-file={{index .HostConfig.LogConfig.Config "max-file"}}' "$id")
		echo "log  $name $cfg"
		case "$cfg" in "json-file max-size=20m max-file=5") ;; *) bad "$stack: $name runs with log config '$cfg'" ;; esac
	done

	# The proxy, from a container on the heal network: /_ping answers, a create is refused.
	local net="${project}_heal" out
	out=$(docker run --rm --network "$net" "$probe" wget -q -O- http://heal-proxy:2375/_ping 2>&1) || true
	if [ "$out" = OK ]; then echo "ok   $stack: heal-proxy answers /_ping"; else bad "$stack: heal-proxy /_ping answered '$out'"; fi
	if out=$(docker run --rm --network "$net" "$probe" wget -q -O- --header 'Content-Type: application/json' \
		--post-data '{"Image":"busybox"}' http://heal-proxy:2375/containers/create 2>&1); then
		bad "$stack: heal-proxy let a container create through: $out"
	fi
	case "$out" in *403*) echo "ok   $stack: heal-proxy refused a container create ($out)" ;; *) bad "$stack: the create was not refused with 403: $out" ;; esac

	# Wedge db: its health check is pg_isready on the local socket. Removing the socket file fails it while the
	# postmaster and the container keep running; a restart makes postgres create the socket again.
	local db before
	db=$(compose ps -q db)
	before=$(docker inspect -f '{{.State.StartedAt}}' "$db")
	compose exec -T db rm /var/run/postgresql/.s.PGSQL.5432
	if compose exec -T db pg_isready -U alpha -d alpha > /dev/null 2>&1; then bad "$stack: pg_isready still passes with the socket gone"; fi
	echo "ok   $stack: db wedged at $(date -u +%T), container still $(docker inspect -f '{{.State.Status}}' "$db"), started $before"

	local deadline=$((SECONDS + 240)) seen_unhealthy="" started health
	while [ "$SECONDS" -lt "$deadline" ]; do
		started=$(docker inspect -f '{{.State.StartedAt}}' "$db")
		health=$(docker inspect -f '{{.State.Health.Status}}' "$db")
		[ "$health" != unhealthy ] || seen_unhealthy=yes
		if [ "$started" != "$before" ] && [ "$health" = healthy ]; then break; fi
		sleep 3
	done
	compose logs --no-color heal > "$work/$stack-heal.log" 2>&1 || true
	echo "--- $stack heal log:"
	grep -E 'restart|unhealthy|error|ERROR' "$work/$stack-heal.log" || cat "$work/$stack-heal.log"
	echo "---"
	if [ "$started" = "$before" ]; then
		bad "$stack: db was not restarted within 240 s (health $health, unhealthy seen: ${seen_unhealthy:-no})"
		compose logs --no-color heal-proxy | tail -n 40
	elif [ "$health" != healthy ]; then
		bad "$stack: db restarted at $started but is $health"
	else
		echo "ok   $stack: db restarted at $started (was $before) and is healthy again at $(date -u +%T)"
	fi
	grep -qE "container .*db.* is unhealthy, restarting it" "$work/$stack-heal.log" || bad "$stack: heal's log never said it was restarting db"
	grep -qE "container .*db.* restarted successfully" "$work/$stack-heal.log" || bad "$stack: heal's log never said db restarted successfully"

	compose down -v > /dev/null 2>&1 || true
	rm -f .env
	current=""
	unset "${stubs[@]%%=*}"
}

start=$SECONDS
one_stack selfhost
one_stack deploy
echo "took $((SECONDS - start)) s"
if [ "$fail" = 0 ]; then echo "HEAL SMOKE PASS"; else echo "HEAL SMOKE FAIL"; exit 1; fi
