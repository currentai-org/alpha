#!/usr/bin/env bash
# Move a running stack's database from the bundled Postgres to one you run elsewhere, keeping every row.
# README.md, "Move your install", gives the steps around it.
#
#   ./move-db.sh 'postgres://<user>:<password>@<host>:5432/<database>'
#
# In order:
#   1. backup.sh, into backups/<UTC time>/, so the move can be undone (see "Undo" below).
#   2. Refuses unless the target answers and holds no tables of its own.
#   3. Stops web and the worker, so nothing is written after the copy starts.
#   4. pg_dump of the bundled database (all but the worker's job queue, schema pgboss, which the worker
#      sets up again when it starts), loaded into the target in one transaction: a failed load leaves
#      the target as it was.
#   5. Counts every table's rows on both sides; any difference stops here, with .env untouched.
#   6. Writes DATABASE_URL and BUNDLED_DB=0 into .env (the old one is kept as .env.before-move-<time>),
#      stops the bundled db and starts web and the worker on the target.
#
# The bundled db's volume is left in place. Undo: put .env.before-move-<time> back as .env and run your
# usual `docker compose ... up -d`. Once the moved install has served for a while, `docker volume rm
# <project>_db` frees the space.
#
# The target is reached from inside the bundled db's container, so a host name there resolves as it
# would for web: a service on the compose network, or any host the machine can reach.
# Needs docker compose and gzip on the host.
set -euo pipefail
target=${1:?usage: move-db.sh postgres://<user>:<password>@<host>:5432/<database>}
case "$target" in postgres://* | postgresql://*) ;; *) echo "move-db: the target must be a postgres:// URL" >&2; exit 2 ;; esac
here=$(cd "$(dirname "$0")" && pwd)
cd "${ALPHA_COMPOSE_DIR:-$here}"
[ -f .env ] || { echo "move-db: no .env in $(pwd)" >&2; exit 1; }

current=$(sed -n 's/^[[:space:]]*DATABASE_URL=//p' .env | tail -n 1)
current=${current#[\"\']}; current=${current%[\"\']}
if [ -n "$current" ] && [ "$(printf '%s' "$current" | sed -E 's#^[a-z]+://([^@/]*@)?([^:/?]*).*#\2#')" != db ]; then
	echo "move-db: .env's DATABASE_URL already names a Postgres outside this stack; nothing to move" >&2
	exit 1
fi
db=$(docker compose ps -q db)
[ -n "$db" ] || { echo "move-db: the bundled db is not running here; start the stack first" >&2; exit 1; }
project=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$db")
started=$(date +%s)

# psql against the target, from inside the db container (its client matches the server's major version).
on_target() { docker compose exec -T db psql -v ON_ERROR_STOP=1 -X -q "$target" "$@"; }
on_bundled() { docker compose exec -T db psql -v ON_ERROR_STOP=1 -X -q -U alpha -d alpha "$@"; }

# 1. A backup first, whatever happens next.
"$here/backup.sh"

# 2. The target answers and is empty.
on_target -Atc 'select 1' >/dev/null || { echo "move-db: the target does not answer (checked from the db container)" >&2; exit 1; }
taken=$(on_target -Atc "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')")
[ "$taken" = 0 ] || { echo "move-db: the target already holds $taken tables; give it an empty database" >&2; exit 1; }

# 3. Nothing writes during the copy. Whatever is running of web and the worker is started again on failure.
writers=()
for svc in web worker; do
	while read -r id; do [ -n "$id" ] && writers+=("$id"); done < <(docker ps -q \
		--filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$svc")
done
resume() { [ "${#writers[@]}" = 0 ] || docker start "${writers[@]}" >/dev/null; }
trap 'resume; echo "MOVE FAILED: the stack runs on the bundled database as before" >&2' EXIT
[ "${#writers[@]}" = 0 ] || docker stop -t 30 "${writers[@]}" >/dev/null

# 4. Copy. --no-owner and --no-privileges, because the target's user is not the bundled `alpha`.
docker compose exec -T db pg_dump -U alpha -d alpha --exclude-schema=pgboss --no-owner --no-privileges \
	| on_target --single-transaction >/dev/null
echo "ok   database copied to the target"

# 5. Every table's row count, on both sides.
count_sql="select format('select %L || '' '' || count(*) from %I.%I;', table_schema || '.' || table_name, table_schema, table_name)
  from information_schema.tables where table_type = 'BASE TABLE'
  and table_schema not in ('pg_catalog','information_schema','pgboss') order by 1"
counts() { "$1" -Atc "$count_sql" | "$1" -At; }
counts on_bundled > "$(pwd)/.move-db.bundled"
counts on_target > "$(pwd)/.move-db.target"
tables=$(wc -l < .move-db.bundled)
rows=$(awk '{ s += $NF } END { print s + 0 }' .move-db.bundled)
if ! diff .move-db.bundled .move-db.target >&2; then
	rm -f .move-db.bundled .move-db.target
	echo "move-db: the row counts above differ between the bundled database and the target" >&2
	exit 1
fi
rm -f .move-db.bundled .move-db.target
echo "ok   $tables tables, $rows rows, the same on both sides"

# 6. Point the stack at the target.
kept=".env.before-move-$(date -u +%Y%m%dT%H%M%SZ)"
cp -p .env "$kept"
grep -vE '^[[:space:]]*(DATABASE_URL|BUNDLED_DB)=' "$kept" > .env.move-db.tmp || true
printf 'DATABASE_URL=%s\nBUNDLED_DB=0\n' "$target" >> .env.move-db.tmp
chmod --reference="$kept" .env.move-db.tmp 2>/dev/null || true
mv .env.move-db.tmp .env
echo "ok   .env names the target (the old one is $kept)"

docker compose stop db >/dev/null
trap - EXIT
# --no-deps: web's depends_on names the db service, which no longer runs. Recreating with the new .env
# is what moves them.
services=()
for svc in web worker; do
	[ -n "$(docker compose ps -a -q "$svc" 2>/dev/null)" ] && services+=("$svc")
done
docker compose up -d --no-deps --force-recreate --wait "${services[@]}"
echo "MOVE DONE in $(($(date +%s) - started)) s: the stack runs on the target; the bundled db volume ${project}_db is kept"
