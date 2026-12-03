# shellcheck shell=bash
# The images an environment can go back to without a rebuild, sourced by release.sh and pins.test.sh.
#
# Each release's upload under images/ expires after 3 days, and a successful release removes older images from the
# host, so a rollback to the previous release reads the bucket. pin BUCKET TAG SHA256 keeps two: it copies
# images/TAG.tar.gz to pinned/TAG.tar.gz tagged currentbot:keep=current (its sha256 in the object's metadata, for the
# host's check), moves the old current to keep=previous and the old previous to keep=none. The bucket's lifecycle
# expires only pinned/ objects tagged keep=none (a day later); current and previous never expire.

pin() {
	local bucket=$1 tag=$2 sha=$3 key keep
	# The same image released again: it is already current, and nothing moves.
	keep=$(aws_ s3api get-object-tagging --bucket "$bucket" --key "pinned/$tag.tar.gz" \
		--query "TagSet[?Key=='currentbot:keep'].Value | [0]" --output text 2>/dev/null || true)
	[ "$keep" != current ] || { echo "pinned: $tag.tar.gz is already current"; return 0; }
	for key in $(aws_ s3api list-objects-v2 --bucket "$bucket" --prefix pinned/ --query 'Contents[].Key' --output text); do
		[ "$key" != None ] && [ "$key" != "pinned/$tag.tar.gz" ] || continue
		keep=$(aws_ s3api get-object-tagging --bucket "$bucket" --key "$key" \
			--query "TagSet[?Key=='currentbot:keep'].Value | [0]" --output text)
		case "$keep" in
		current) keep=previous ;;
		previous) keep=none ;;
		*) continue ;;
		esac
		aws_ s3api put-object-tagging --bucket "$bucket" --key "$key" \
			--tagging "TagSet=[{Key=currentbot:keep,Value=$keep}]" >/dev/null
		echo "pinned: ${key#pinned/} is now $keep"
	done
	aws_ s3api copy-object --bucket "$bucket" --key "pinned/$tag.tar.gz" --copy-source "$bucket/images/$tag.tar.gz" \
		--metadata "sha256=$sha" --metadata-directive REPLACE \
		--tagging "currentbot:keep=current" --tagging-directive REPLACE >/dev/null
	echo "pinned: $tag.tar.gz is now current"
}
