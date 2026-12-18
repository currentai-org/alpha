#!/usr/bin/env bash
# Back up a running Alpha stack: the database as a plain SQL dump, and every volume that holds state
# the database does not, as a tarball each. With RESTIC_REPOSITORY in .env, each backup also goes off
# this machine as a restic snapshot, a daily timer takes it, and a weekly one restores the newest
# snapshot into a throwaway stack. README.md, "Back up and restore", says what to keep safe beside it.
#
#   ./backup.sh                  # into backups/<UTC timestamp>/ beside this file
#   ./backup.sh /srv/alpha-bak   # into that directory
#   ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh   # the stack in the current directory (deploy/)
#   sudo ./backup.sh --install-timer   # daily backup and weekly restore check, as systemd timers
#   ./backup.sh --check-restore        # what the weekly timer runs
#
# What it writes:
#   db.sql.gz              pg_dump --clean --if-exists, so restore.sh replaces what a fresh database holds;
#                          without the worker's job queue (schema pgboss), which the worker rebuilds at start
#                          left out, with a line saying so, when DATABASE_URL names a Postgres outside the stack
#   <volume>.tar.gz        one per volume the stack has of: files (selfhost/'s local store, key objects
#                          included), local-files (deploy/'s), objects (the s3 profile's SeaweedFS),
#                          agent-secrets and agent-data (the sandbox profile)
#   readback.tsv           the number of conversations and accounts, and one account's conversation as a
#                          digest of its row, read just before the dump; --check-restore reads them back
#
# The dump runs while the app serves. The services that write to those volumes are stopped for the
# seconds the copy takes and started again, so no file is copied half written. .env is not copied: it
# holds BETTER_AUTH_SECRET, RESTIC_PASSWORD and any sealing master key, which belong somewhere other than
# the backups, and so does the keys/ directory beside compose.yaml, where the master-key service keeps the
# key it made: it is not a volume, and nothing here reads it.
#
# Off this machine, with restic (BSD-2-Clause, https://restic.net) installed on the host:
#   RESTIC_REPOSITORY      where the snapshots go, any restic repository: sftp:user@host:/srv/alpha,
#                          s3:https://..., b2:bucket:alpha, rest:https://... It is created on the first run.
#   RESTIC_PASSWORD        the key the repository is encrypted with. Keep a copy apart from it: without
#                          it no snapshot opens.
#   RESTIC_ENV_FILE        optional: a file of the backend's own credentials (AWS_ACCESS_KEY_ID, B2_ACCOUNT_ID,
#                          ...), given to restic only, so they never mix with the stack's own .env settings
#   RESTIC_FORGET          the snapshots the weekly check keeps (default --keep-daily 7 --keep-weekly 5
#                          --keep-monthly 12)
#   ALPHA_BACKUP_KEEP_LOCAL  backups/ directories kept here once pushed (default 3)
#   ALERT_URL              a failed backup or restore check is posted there, as update.sh does
#   MASTER_KEY_OFFBOX      set to the value the warning prints once you have copied keys/master.json off
#                          this machine; until then every run warns, and posts the warning. It is your word,
#                          not a check, and a key made again needs a new copy and a new value
# Each is read from the environment or from .env. Needs docker compose and gzip on the host, and restic
# for the off-machine copy.
set -euo pipefail
# The dump holds chats, password hashes and sessions: every file and folder this writes is the owner's alone.
umask 077
here=$(cd "$(dirname "$0")" && pwd)
mode=backup
case "${1:-}" in
--install-timer) mode=timer ;;
--check-restore) mode=check ;;
# What the daily timer runs: a backup that waits out a running update.sh and must reach the repository.
--scheduled) mode=scheduled ;;
-*)
	echo "usage: backup.sh [directory | --install-timer | --check-restore]" >&2
	exit 2
	;;
esac
# A directory given on the command line is read from where you ran this; the default sits beside the
# compose file.
if [ "$mode" = backup ] && [ -n "${1:-}" ]; then mkdir -p "$1" && out=$(cd "$1" && pwd); fi
cd "${ALPHA_COMPOSE_DIR:-$here}"
dir=$(pwd)

# A setting from the environment, else the last NAME= line of .env, its quotes removed.
setting() {
	local v=${!1:-}
	[ -n "$v" ] || v=$(sed -n "s/^[[:space:]]*$1=//p" .env 2> /dev/null | tail -n 1 | sed -E "s/^[\"']//; s/[\"']$//")
	printf '%s' "$v"
}
# Every failure is POSTed to ALERT_URL as one line, the way update.sh posts its own (README.md, "Alerts").
alert() {
	local url
	url=$(setting ALERT_URL)
	[ -n "$url" ] || return 0
	curl -fsS --max-time 10 --retry 2 -H 'Content-Type: text/plain' --data-binary "Alpha backup.sh on ${HOSTNAME:-$(uname -n)}: $1" "$url" > /dev/null 2>&1 ||
		echo "backup: could not post this to ALERT_URL" >&2
}
alerted=
fail() {
	echo "backup: $*" >&2
	alert "$*"
	alerted=1
	exit 1
}

repo=$(setting RESTIC_REPOSITORY)
# The repository as it may be shown: a password in its URL is left out.
shown=$(printf '%s' "$repo" | sed -E 's#//[^/@]*@#//***@#')
# restic gets the repository, its password and the backend's credentials from RESTIC_ENV_FILE, and none
# of the rest of .env.
restic_run() {
	local -a vars=("RESTIC_REPOSITORY=$repo")
	local name v line file
	for name in RESTIC_PASSWORD RESTIC_PASSWORD_FILE RESTIC_PASSWORD_COMMAND RESTIC_CACHE_DIR; do
		v=$(setting "$name")
		[ -z "$v" ] || vars+=("$name=$v")
	done
	file=$(setting RESTIC_ENV_FILE)
	if [ -n "$file" ]; then
		[ -r "$file" ] || fail "RESTIC_ENV_FILE names $file, which this user cannot read"
		while IFS= read -r line || [ -n "$line" ]; do
			case "$line" in '' | '#'*) continue ;; *=*) ;; *) continue ;; esac
			v=${line#*=}
			v=${v#[\"\']}
			v=${v%[\"\']}
			vars+=("${line%%=*}=$v")
		done < "$file"
	fi
	env "${vars[@]}" restic "$@"
}
restic_ready() {
	command -v restic > /dev/null || fail "RESTIC_REPOSITORY is set but restic is not installed here (apt install restic, or https://restic.net)"
	[ -n "$(setting RESTIC_PASSWORD)$(setting RESTIC_PASSWORD_FILE)$(setting RESTIC_PASSWORD_COMMAND)" ] ||
		fail "RESTIC_REPOSITORY is set but RESTIC_PASSWORD is not: add it to .env, and keep a copy apart from the repository"
	restic_run cat config > /dev/null 2> "$work/open.log" && return 0
	if ! restic_run init > "$work/init.log" 2>&1; then
		# restic 0.13 and later say "config file already exists"; earlier ones "already initialized".
		grep -qE 'already (exists|initialized)' "$work/init.log" &&
			fail "the restic repository $shown exists but will not open with this RESTIC_PASSWORD: $(tail -n 1 "$work/open.log")"
		fail "restic can neither open nor create the repository $shown: $(tail -n 2 "$work/init.log" | tr '\n' ' ')"
	fi
	echo "ok   created the restic repository $shown"
}

# The key every sealed file opens with lives in keys/master.json on this machine alone until you copy it.
# Nothing here can see a copy (the file is root's, and the copy is elsewhere), so MASTER_KEY_OFFBOX in .env
# is your word that you made one: it names this key file by inode and modification time, which can be read
# without reading the key, so a key made again (a new install, keys/ deleted) warns again until you copy
# that one too.
warn_master_key() {
	[ -e keys/master.json ] || return 0
	local id
	id=$(stat -c '%i-%Y' keys/master.json)
	[ "$(setting MASTER_KEY_OFFBOX)" != "$id" ] || return 0
	local msg="keys/master.json, the key every sealed file opens with, has no copy off this machine that you have told backup.sh about: copy it somewhere apart from the backups (sudo cat keys/master.json), then set MASTER_KEY_OFFBOX=$id in .env (README.md, \"Off this machine\")"
	echo "backup: WARNING: $msg" >&2
	alert "warning: $msg"
}

if [ "$mode" = timer ]; then
	[ "$(id -u)" = 0 ] || fail "--install-timer writes to /etc/systemd/system: run it with sudo"
	[ -s .env ] || fail "no .env here ($dir): run setup.sh first"
	[ -n "$repo" ] || fail "the timer sends every backup off this machine: set RESTIC_REPOSITORY and RESTIC_PASSWORD in .env first (README.md, \"Back up and restore\")"
	command -v restic > /dev/null || fail "restic is not installed here (apt install restic, or https://restic.net)"
	# The service runs as whoever owns .env, so the backups and restic's cache belong to that user, who
	# has to be able to run docker.
	owner=$(stat -c %U .env)
	if [ "$owner" != root ] && ! id -nG "$owner" | tr ' ' '\n' | grep -qx docker; then
		fail "$owner owns $dir but is not in the docker group, so the timer could not run docker as $owner"
	fi
	for unit in backup:--scheduled backup-check:--check-restore; do
		cat > "/etc/systemd/system/alpha-${unit%%:*}.service" << UNIT
[Unit]
Description=Alpha backup.sh ${unit#*:} ($dir)
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=$owner
WorkingDirectory=$dir
Environment=ALPHA_COMPOSE_DIR=$dir
ExecStart=$here/backup.sh ${unit#*:}
UNIT
	done
	cat > /etc/systemd/system/alpha-backup.timer << 'UNIT'
[Unit]
Description=Back up Alpha and send it off this machine every night

[Timer]
OnCalendar=*-*-* 03:30
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
UNIT
	cat > /etc/systemd/system/alpha-backup-check.timer << 'UNIT'
[Unit]
Description=Restore Alpha's newest snapshot into a throwaway stack every week

[Timer]
OnCalendar=Sun *-*-* 05:00
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
UNIT
	systemctl daemon-reload
	systemctl enable --now alpha-backup.timer alpha-backup-check.timer
	echo "timers installed, running as $owner: systemctl list-timers 'alpha-backup*'; systemctl start alpha-backup takes one now; journalctl -u alpha-backup -u alpha-backup-check"
	warn_master_key
	exit 0
fi

mkdir -p backups
# Folders an earlier run left open to others close here; what is inside is then out of their reach.
chmod 700 backups
work=$(mktemp -d "$dir/backups/.work.XXXXXX")
writers=()
throwaway=
on_exit() {
	local rc=$?
	[ "${#writers[@]}" = 0 ] || docker start "${writers[@]}" > /dev/null || true
	if [ -n "$throwaway" ]; then
		COMPOSE_PROJECT_NAME=$throwaway docker compose down -v --remove-orphans > /dev/null 2>&1 || true
		for vol in files local-files objects agent-secrets agent-data; do docker volume rm "${throwaway}_$vol" > /dev/null 2>&1 || true; done
	fi
	rm -rf "$work"
	if [ "$rc" != 0 ] && [ -z "$alerted" ]; then alert "$mode stopped with exit status $rc; its output says where"; fi
}
trap on_exit EXIT

# DATABASE_URL naming a host other than the bundled `db` means the data lives in a Postgres this stack
# does not run: the database is left to that server's own backups, and the volumes are still copied.
dburl=$(setting DATABASE_URL)
dbhost=$(printf '%s' "$dburl" | sed -E 's#^[a-z]+://([^@/]*@)?([^:/?]*).*#\2#')
external=
if [ -n "$dburl" ] && [ "$dbhost" != db ]; then external=$dbhost; fi

sql() { docker compose exec -T db psql -U alpha -d alpha -tA -F '	' -v ON_ERROR_STOP=1 -c "$1"; }
# How many conversations and accounts there are, and the account conversation least recently touched as a
# digest of its whole row: the one a restore should give back unchanged. One line, tab-separated.
readback_sql="select (select count(*) from conversations), (select count(*) from users),
	coalesce((select c.id || ' ' || md5(c::text) from conversations c where c.user_id is not null
		order by c.updated_at nulls first, c.id limit 1), '-')"
readback() { sql "$readback_sql"; }

if [ "$mode" = check ]; then
	[ -n "$repo" ] || fail "--check-restore restores the newest restic snapshot: set RESTIC_REPOSITORY in .env"
	restic_ready
	warn_master_key
	project=$(docker compose config 2> /dev/null | sed -n 's/^name: //p' | head -n 1)
	[ -n "$project" ] || fail "docker compose cannot read the stack in $dir"
	started=$(date +%s)
	keepf=$(setting RESTIC_FORGET)
	read -ra keepf <<< "${keepf:---keep-daily 7 --keep-weekly 5 --keep-monthly 12}"
	# Each backup is a new directory, so snapshots are grouped by host and tags, never by path.
	restic_run forget --tag "stack=$project" --group-by host,tags "${keepf[@]}" --prune > "$work/forget.log" 2>&1 ||
		fail "restic forget --prune failed on $shown: $(tail -n 2 "$work/forget.log" | tr '\n' ' ')"
	restic_run check > "$work/check.log" 2>&1 || fail "restic check found $shown damaged: $(tail -n 2 "$work/check.log" | tr '\n' ' ')"
	echo "ok   restic check: $shown has no errors"
	restic_run restore latest --tag "stack=$project" --target "$work/restored" > "$work/restore.log" 2>&1 ||
		fail "restic could not restore the newest snapshot of $project from $shown: $(tail -n 2 "$work/restore.log" | tr '\n' ' ')"
	src=$(find "$work/restored" -type f \( -name db.sql.gz -o -name '*.tar.gz' \) | head -n 1)
	[ -n "$src" ] || fail "the newest snapshot of $project in $shown holds no backup"
	src=$(dirname "$src")
	echo "ok   restored the newest snapshot ($(basename "$src")) from $shown"
	if [ -n "$external" ]; then
		for f in "$src"/*.tar.gz; do [ -e "$f" ] || continue; gzip -t "$f" || fail "$(basename "$f") in the newest snapshot is damaged"; done
		echo "RESTORE CHECK PASS in $(($(date +%s) - started)) s: the volume archives are whole; the database on $external is that server's to check"
		exit 0
	fi
	# A stack of its own, beside the one serving, with only a database and the volumes the backup holds;
	# restore.sh loads the backup into it, and the whole stack is removed afterwards.
	throwaway="$project-restore-check"
	export COMPOSE_PROJECT_NAME=$throwaway
	docker compose down -v --remove-orphans > /dev/null 2>&1 || true
	docker compose up -d --wait db > "$work/up.log" 2>&1 || fail "the throwaway stack's database would not start: $(tail -n 2 "$work/up.log" | tr '\n' ' ')"
	# A new database volume starts Postgres twice: once to initialise it, then for real. Healthy during the
	# first start is not ready, so wait for the line the image prints between the two.
	# The log is read whole first: piped into grep -q, compose can exit 255 once grep has its match, and pipefail
	# would call that "not ready".
	for _ in $(seq 60); do
		grep -q 'PostgreSQL init process complete' <<< "$(docker compose logs db 2> /dev/null)" &&
			docker compose exec -T db pg_isready -U alpha -d alpha > /dev/null 2>&1 && break
		sleep 2
	done
	docker compose exec -T db pg_isready -U alpha -d alpha > /dev/null 2>&1 || fail "the throwaway stack's database did not finish starting in 120 s"
	for f in "$src"/*.tar.gz; do [ -e "$f" ] || continue; docker volume create "${throwaway}_$(basename "$f" .tar.gz)" > /dev/null; done
	ALPHA_COMPOSE_DIR=$dir "$here/restore.sh" "$src" > "$work/restore-sh.log" 2>&1 ||
		fail "restore.sh could not load the newest snapshot into a throwaway stack: $(tail -n 2 "$work/restore-sh.log" | tr '\n' ' ')"
	got=$(readback) || fail "the restored database cannot be read"
	if [ -s "$src/readback.tsv" ]; then
		[ "$got" = "$(cat "$src/readback.tsv")" ] ||
			fail "the restored database differs from the one backed up: read $(tr '\t' ' ' <<< "$got"), backed up $(tr '\t' ' ' < "$src/readback.tsv")"
	fi
	IFS=$'\t' read -r convs accounts one <<< "$got"
	echo "RESTORE CHECK PASS in $(($(date +%s) - started)) s: $convs conversations and $accounts accounts in a throwaway stack ($throwaway); conversation ${one%% *} reads back unchanged"
	exit 0
fi

if [ "$mode" = scheduled ]; then
	[ -n "$repo" ] || fail "the daily timer sends every backup off this machine, and RESTIC_REPOSITORY is no longer set in .env"
	# update.sh stops and starts the stack; a backup waits for it rather than starting services under it.
	exec 9> .update.lock
	flock -w 3600 9 || fail "update.sh held its lock for an hour, so tonight's backup did not run"
fi
if [ -z "${out:-}" ]; then
	out="backups/$(date -u +%Y%m%dT%H%M%SZ)"
	mkdir -p "$out" && out=$(cd "$out" && pwd)
	default_out=1
fi

if [ -n "$external" ]; then
	web=$(docker compose ps -q web)
	[ -n "$web" ] || fail "the web service is not running here ($dir); start the stack first"
	project=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$web")
	# The image the bundled db would run carries tar.
	helper=${POSTGRES_IMAGE:-postgres:17-alpine}
else
	db=$(docker compose ps -q db)
	[ -n "$db" ] || fail "the db service is not running here ($dir); start the stack first"
	project=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$db")
	# The Postgres image the stack already runs carries tar, so the volume copies pull nothing.
	helper=$(docker inspect -f '{{ .Config.Image }}' "$db")
fi

started=$(date +%s)
if [ -n "$external" ]; then
	echo "skip database: DATABASE_URL points at a Postgres outside this stack ($external); back it up with that server's own tools, such as pg_dump run against it"
else
	# The counts and the dump read one snapshot, so a write while the app serves reaches both or neither:
	# this session holds a repeatable-read transaction open, exports its snapshot and reads the counts in
	# it, and pg_dump dumps that same snapshot.
	coproc hold { docker compose exec -T db psql -U alpha -d alpha -tA -F '	' -q -v ON_ERROR_STOP=1; }
	printf '%s\n' 'begin isolation level repeatable read;' 'select pg_export_snapshot();' >&"${hold[1]}"
	read -r -t 60 snapshot <&"${hold[0]}" || fail "the database did not export a snapshot"
	printf '%s;\n' "$readback_sql" >&"${hold[1]}"
	read -r -t 60 counts <&"${hold[0]}" || fail "the database cannot be read"
	printf '%s\n' "$counts" > "$out/readback.tsv"
	docker compose exec -T db pg_dump -U alpha -d alpha --snapshot="$snapshot" --clean --if-exists --exclude-schema=pgboss |
		gzip > "$out/db.sql.gz.part" || fail "pg_dump failed"
	printf 'commit;\n' >&"${hold[1]}"
	holdin=${hold[1]}
	exec {holdin}>&-
	# shellcheck disable=SC2154 # coproc sets hold_PID
	wait "$hold_PID" || true
	# pg_dump ends a whole dump with this line, so a truncated one fails here too.
	gzip -dc "$out/db.sql.gz.part" | tail -n 5 | grep -q '^-- PostgreSQL database dump complete' ||
		fail "the database dump is incomplete"
	mv "$out/db.sql.gz.part" "$out/db.sql.gz"
	echo "ok   database -> $out/db.sql.gz"
fi

# The running containers of the services that write to the volumes below, in the order they start again:
# what web calls before web, and the worker, whose daily cleanup deletes rows and files, after it.
for svc in seaweedfs agent web worker; do
	while read -r id; do [ -n "$id" ] && writers+=("$id"); done < <(docker ps -q \
		--filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$svc")
done
[ "${#writers[@]}" = 0 ] || docker stop -t 30 "${writers[@]}" > /dev/null

for vol in files local-files objects agent-secrets agent-data; do
	docker volume inspect "${project}_$vol" > /dev/null 2>&1 || continue
	# tar writes to stdout, so the archive is created here, by this user under the umask above, not by
	# the container's root.
	docker run --rm --entrypoint tar -v "${project}_$vol:/volume:ro" "$helper" \
		czf - -C /volume . > "$out/$vol.tar.gz" || fail "copying the $vol volume failed"
	echo "ok   volume ${project}_$vol -> $out/$vol.tar.gz"
done

[ "${#writers[@]}" = 0 ] || docker start "${writers[@]}" > /dev/null
writers=()
echo "BACKUP DONE in $(($(date +%s) - started)) s: $out"

# Taken after the copy here, so a repository out of reach still leaves tonight's backup on this machine.
if [ -n "$repo" ]; then
	restic_ready
	restic_run backup --tag alpha --tag "stack=$project" "$out" > "$work/backup.log" 2>&1 ||
		fail "restic could not send $out to $shown: $(tail -n 2 "$work/backup.log" | tr '\n' ' ')"
	echo "ok   $(grep -oE 'snapshot [0-9a-f]+ saved' "$work/backup.log" || echo 'snapshot saved') to $shown"
	# Off the machine now, so only the newest few stay here as well.
	if [ -n "${default_out:-}" ]; then
		keep=$(setting ALPHA_BACKUP_KEEP_LOCAL)
		find backups -mindepth 1 -maxdepth 1 -type d -name '[0-9]*Z' | sort | head -n "-${keep:-3}" | xargs -r rm -rf
	fi
fi

[ -z "$external" ] || echo "The database on $external is NOT in this backup: back it up there." >&2
echo "Keep .env (BETTER_AUTH_SECRET, RESTIC_PASSWORD, CUSTODIAL_MASTER_IDENTITIES) safe as well, apart from the backups."
[ ! -d keys ] || echo "Keep keys/ (the sealing master key) safe too, and never in the same place as the backups."
[ -n "$repo" ] || echo "This backup is on this machine only: set RESTIC_REPOSITORY in .env to send each one elsewhere (README.md, \"Back up and restore\")."
warn_master_key
