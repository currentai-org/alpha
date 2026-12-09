#!/usr/bin/env bash
# Counts what the people on an Open WebUI instance use, from its Postgres database, and prints counts only: no
# message text, titles, names, emails or ids. It answers what a move to Alpha has to carry and the load it has to
# take. Run it where the database is reachable, with psql:
#
#   DATABASE_URL=postgresql://<read-only user>@<host>/<db> selfhost/open-webui-usage/counts.sh > counts.tsv
#
# Every query runs in a read-only transaction (default_transaction_read_only), so the script cannot write even as
# a role that could. Each line is `name<TAB>value`. Values are whole numbers, except `alembic_head` (the schema
# revision, which names the Open WebUI release to import from) and the model ids in `turns_30d_model:<id>`, which
# name models, not people. A table this release lacks prints `-1`. WINDOW_NOW (epoch seconds) fixes "now" for a
# rerun; it defaults to the database's clock.
set -euo pipefail
: "${DATABASE_URL:?set DATABASE_URL to the Open WebUI database}"

export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=120000"
q() { psql "$DATABASE_URL" -X -q -A -t -F $'\t' -v ON_ERROR_STOP=1 -c "$1"; }

now=${WINDOW_NOW:-$(q "select extract(epoch from now())::bigint")}
d30=$((now - 30 * 86400))
d90=$((now - 90 * 86400))
has() { [ "$(q "select to_regclass('public.\"$1\"') is not null")" = t ]; }

# count NAME TABLE [WHERE]: rows, then people with at least one row (by user_id).
count() {
	if has "$2"; then
		printf '%s_rows\t%s\n' "$1" "$(q "select count(*) from \"$2\" ${3:+where $3}")"
		printf '%s_people\t%s\n' "$1" "$(q "select count(distinct user_id) from \"$2\" ${3:+where $3}")"
	else
		printf '%s_rows\t-1\n%s_people\t-1\n' "$1" "$1"
	fi
}

if has alembic_version; then printf 'alembic_head\t%s\n' "$(q "select string_agg(version_num, ',') from alembic_version")"; fi
printf 'window_now\t%s\n' "$now"
printf 'people\t%s\n' "$(q "select count(*) from \"user\"")"
printf 'people_active_30d\t%s\n' "$(q "select count(*) from \"user\" where last_active_at >= $d30")"
printf 'people_active_90d\t%s\n' "$(q "select count(*) from \"user\" where last_active_at >= $d90")"
printf 'chats\t%s\n' "$(q "select count(*) from chat")"
printf 'chats_archived\t%s\n' "$(q "select count(*) from chat where archived")"

# Messages. chat_message holds one row per message where the release writes it; its created_at may be in seconds or
# milliseconds, so both are brought to seconds. The chat table's JSON is counted too (keys only, never values), for
# a release or an old chat whose messages live only there.
if has chat_message; then
	ts="(case when created_at > 10000000000 then created_at / 1000 else created_at end)"
	printf 'messages\t%s\n' "$(q "select count(*) from chat_message")"
	printf 'turns_30d\t%s\n' "$(q "select count(*) from chat_message where role = 'user' and $ts >= $d30")"
	printf 'turns_90d\t%s\n' "$(q "select count(*) from chat_message where role = 'user' and $ts >= $d90")"
	printf 'people_sending_30d\t%s\n' "$(q "select count(distinct user_id) from chat_message where role = 'user' and $ts >= $d30")"
	printf 'people_sending_90d\t%s\n' "$(q "select count(distinct user_id) from chat_message where role = 'user' and $ts >= $d90")"
	printf 'turns_busiest_hour_30d\t%s\n' "$(q "select coalesce(max(n), 0) from (select count(*) n from chat_message where role = 'user' and $ts >= $d30 group by $ts / 3600) h")"
	q "select 'turns_30d_model:' || coalesce(model_id, '(none)'), count(*) from chat_message where role = 'assistant' and $ts >= $d30 group by 1 order by 2 desc"
else
	printf 'messages\t-1\n'
fi
printf 'messages_in_chat_json\t%s\n' "$(q "select coalesce(sum((select count(*) from json_object_keys(coalesce(chat::json -> 'history' -> 'messages', '{}'::json)))), 0) from chat")"

count folders folder
count shared_chats shared_chat
count shared_links chat "share_id is not null"
count memory memory
count notes note
count channels channel
count calendar_events calendar_event
count knowledge knowledge
count api_keys_used_90d api_key "last_used_at >= $d90"
count files file
if has file; then
	printf 'file_bytes\t%s\n' "$(q "select coalesce(sum((meta::json ->> 'size')::bigint), 0) from file where (meta::json ->> 'size') ~ '^[0-9]+$'")"
fi
