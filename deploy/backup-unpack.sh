#!/usr/bin/env bash
# Turn one archive the backup profile wrote (README.md, "Scheduled backups") into the directory
# ../selfhost/restore.sh reads: db.sql.gz, the database dump, and files.tar.gz, the files volume.
#
#   ./backup-unpack.sh scheduled-backups/alpha-backup-2026-12-01T04-00-00.tar.gz.gpg
#   ALPHA_COMPOSE_DIR=. ../selfhost/restore.sh backups/restore-alpha-backup-2026-12-01T04-00-00
#
# A second argument names the output directory instead. The passphrase is BACKUP_PASSPHRASE from the
# environment, else from .env here, else gpg asks for it. gpg decrypts (the archive is OpenPGP, written by
# docker-volume-backup); the tarball is unpacked inside a container as root, so the files keep the owners
# they had in the volume. Needs gpg and docker. Prints `UNPACKED <dir>` at the end.
set -euo pipefail
fail() { echo "backup-unpack: $*" >&2; exit 1; }
src=${1:?usage: backup-unpack.sh <alpha-backup-...tar.gz.gpg> [output directory]}
[ -f "$src" ] || fail "no file $src"
src=$(cd "$(dirname "$src")" && pwd)/$(basename "$src")
if [ -n "${2:-}" ]; then mkdir -p "$2" && out=$(cd "$2" && pwd); fi
cd "${ALPHA_COMPOSE_DIR:-$(dirname "$0")}"
name=$(basename "$src")
name=${name%%.tar.gz*}
if [ -z "${out:-}" ]; then
	mkdir -p "backups/restore-$name"
	out=$(cd "backups/restore-$name" && pwd)
fi
[ -z "$(ls -A "$out")" ] || fail "$out is not empty"

pass=${BACKUP_PASSPHRASE:-$(sed -n 's/^[[:space:]]*BACKUP_PASSPHRASE=//p' .env 2>/dev/null | tail -n 1)}
pass=${pass#[\"\']}
pass=${pass%[\"\']}
decrypt() {
	case "$src" in
	*.gpg)
		if [ -n "$pass" ]; then
			gpg --batch --quiet --pinentry-mode loopback --passphrase-fd 3 --decrypt "$src" 3<<<"$pass"
		else
			gpg --quiet --decrypt "$src"
		fi
		;;
	*.tar.gz) cat "$src" ;;
	*) fail "$src is neither a .tar.gz.gpg nor a .tar.gz" ;;
	esac
}

# The archive holds backup/db/db.sql.gz and backup/files/, the files volume as it was.
helper=${POSTGRES_IMAGE:-postgres:17-alpine}
decrypt | docker run --rm -i -v "$out:/out" --entrypoint sh "$helper" -c '
	set -eu
	mkdir /x
	tar xzf - -C /x
	[ -s /x/backup/db/db.sql.gz ] || { echo "backup-unpack: the archive has no database dump" >&2; exit 1; }
	[ -d /x/backup/files ] || { echo "backup-unpack: the archive has no files volume" >&2; exit 1; }
	cp /x/backup/db/db.sql.gz /out/db.sql.gz
	tar czf /out/files.tar.gz -C /x/backup/files .
	chown "$1" /out/db.sql.gz /out/files.tar.gz
' sh "$(id -u):$(id -g)"
echo "UNPACKED $out"
