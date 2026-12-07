#!/bin/sh
# Serves every .db file in /data, each opened immutable (read-only, never locked or written), with
# /data/metadata.json for titles, sources and licences when it is there. A folder with no .db stops the
# service with what to do, rather than serving nothing.
set -eu
set --
for f in /data/*.db; do
	[ -e "$f" ] && set -- "$@" -i "$f"
done
if [ $# -eq 0 ]; then
	echo "datasette: no .db file in the data folder (DATASETTE_DIR, ./data by default). Put a SQLite file there: selfhost/README.md, \"Answer from your own data\"." >&2
	exit 1
fi
[ -f /data/metadata.json ] && set -- "$@" --metadata /data/metadata.json
# A query returns at most 100 rows: each result goes into the model's context, so a bigger one costs
# tokens and pushes the question out.
exec datasette serve --host 0.0.0.0 --port 8001 --setting max_returned_rows 100 "$@"
