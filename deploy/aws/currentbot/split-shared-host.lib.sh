# shellcheck shell=bash
# split-shared-host.sh's choice of dev's Doppler config, sourced by it and by split-shared-host.test.sh.

# same_as_prd KEY HASH: whether HASH, the sha256 of the value dev's host reads for KEY, is the sha256 of KEY in
# $DOPPLER_PROJECT's prd config. Prints match or mismatch only. doppler prints a newline after the value, which the
# host's side (printf '%s' "$(aws ...)") does not hash, so it is dropped here too.
same_as_prd() {
	local want
	want=$(doppler secrets get "$1" --project "$DOPPLER_PROJECT" --config prd --plain 2>/dev/null | python3 -c 'import sys; sys.stdout.write(sys.stdin.read().removesuffix("\n"))' | sha256sum | cut -d' ' -f1)
	if [ -n "$2" ] && [ "$2" = "$want" ]; then echo "dev $1: match (prd's)"; else echo "dev $1: MISMATCH with prd's" >&2; return 1; fi
}

# required_gap PREFIX HAVE: the parameters under PREFIX that the module's run script needs and HAVE (one name per line)
# lacks, space-separated. An optional secret ($OPTIONAL, optional-secrets.txt) is not needed: the run script starts
# without it.
required_gap() {
	local k gap=""
	for k in $SECRETS config; do
		grep -qx "$k" <<<"$OPTIONAL" && continue
		grep -qx "$1/$k" <<<"$2" || gap="$gap $k"
	done
	echo "$gap"
}
