#!/bin/bash
# Offline test of pins.sh against a stub aws whose bucket is a directory: one file per object, holding its keep tag.
# Run: ./pins.test.sh
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/b/images" "$work/b/pinned"
cat > "$work/bin/aws" <<'S'
#!/bin/bash
# s3api list-objects-v2 / get-object-tagging / put-object-tagging / copy-object, on $BUCKET_DIR.
op=$2; shift 2
while [ $# -gt 0 ]; do
	case "$1" in
	--key) key=$2 ;; --tagging) tagging=$2 ;; --copy-source) src=$2 ;; --metadata) meta=$2 ;;
	esac
	shift
done
case "$op" in
list-objects-v2) k=$(cd "$BUCKET_DIR" && ls pinned/* 2>/dev/null | tr '\n' '\t'); echo "${k:-None}" ;;
get-object-tagging) cat "$BUCKET_DIR/$key" ;;
put-object-tagging) v=${tagging##*Value=}; echo "${v%%\}*}" > "$BUCKET_DIR/$key" ;;
copy-object)
	[ -e "$BUCKET_DIR/${src#*/}" ] || { echo "no source ${src#*/}" >&2; exit 1; }
	echo "${tagging#currentbot:keep=}" > "$BUCKET_DIR/$key"
	echo "$meta" > "$BUCKET_DIR/$key.meta"
	;;
*) echo "stub aws: unexpected $op" >&2; exit 99 ;;
esac
S
chmod +x "$work/bin/aws"
export PATH="$work/bin:$PATH" BUCKET_DIR="$work/b"
aws_() { aws "$@"; }
. ./pins.sh
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got '$2', want '$3')"; fail=1; fi; }
# keeps: each pinned object and its tag, sorted.
keeps() { for f in "$work"/b/pinned/*.tar.gz; do printf '%s=%s ' "$(basename "$f" .tar.gz)" "$(cat "$f")"; done; }
release() { touch "$work/b/images/$1.tar.gz"; pin bucket "$1" "sha-$1" >/dev/null; }

release aaaaaaaaaaaa
check "first release is current" "$(keeps)" "aaaaaaaaaaaa=current "
check "its sha256 is in the object's metadata" "$(cat "$work/b/pinned/aaaaaaaaaaaa.tar.gz.meta")" "sha256=sha-aaaaaaaaaaaa"
release bbbbbbbbbbbb
check "second release: the first becomes previous" "$(keeps)" "aaaaaaaaaaaa=previous bbbbbbbbbbbb=current "
release cccccccccccc
check "third release: the first is released to expire" "$(keeps)" "aaaaaaaaaaaa=none bbbbbbbbbbbb=previous cccccccccccc=current "
release cccccccccccc
check "the same image again changes nothing" "$(keeps)" "aaaaaaaaaaaa=none bbbbbbbbbbbb=previous cccccccccccc=current "
release bbbbbbbbbbbb
check "going back to the previous swaps the two" "$(keeps)" "aaaaaaaaaaaa=none bbbbbbbbbbbb=current cccccccccccc=previous "
exit $fail
