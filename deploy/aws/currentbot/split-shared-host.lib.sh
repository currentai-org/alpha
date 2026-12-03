# shellcheck shell=bash
# split-shared-host.sh's choice of dev's Doppler config, sourced by it and by split-shared-host.test.sh.

# dev_source CONFIG_A CONFIG_B: which of two configs of $DOPPLER_PROJECT holds the Slack app token the old host's dev
# runs on now (/currentbot/SLACK_APP_TOKEN). Each value is held in a variable and only its sha256 is compared; none is
# printed. Exactly one must match: it is printed, and the other is named as the one to fix. Refuses on none or both.
dev_source() {
	local a=$1 b=$2 live ha hb hl n=0 match="" other=""
	live=$(aws_ ssm get-parameter --name /currentbot/SLACK_APP_TOKEN --with-decryption --query Parameter.Value --output text)
	hl=$(printf '%s' "$live" | sha256sum | cut -d' ' -f1)
	live=""
	ha=$(doppler secrets get SLACK_APP_TOKEN --project "$DOPPLER_PROJECT" --config "$a" --plain 2>/dev/null | sha256sum | cut -d' ' -f1)
	hb=$(doppler secrets get SLACK_APP_TOKEN --project "$DOPPLER_PROJECT" --config "$b" --plain 2>/dev/null | sha256sum | cut -d' ' -f1)
	[ "$ha" != "$hl" ] || { n=$((n + 1)); match=$a; other=$b; }
	[ "$hb" != "$hl" ] || { n=$((n + 1)); match=$b; other=$a; }
	case $n in
	1)
		echo "the live dev Slack app token is $DOPPLER_PROJECT/$match's; fix $DOPPLER_PROJECT/$other's SLACK_APP_TOKEN to agree" >&2
		echo "$match,$other"
		;;
	0)
		echo "the live dev Slack app token is in neither $DOPPLER_PROJECT/$a nor $DOPPLER_PROJECT/$b; put it in the one dev" \
			"should read first, then run this stage again. Nothing changed." >&2
		return 1
		;;
	*)
		echo "both $DOPPLER_PROJECT/$a and $DOPPLER_PROJECT/$b hold the live dev Slack app token, so neither is the one to" \
			"read first; remove it from the one that is not dev's, then run this stage again. Nothing changed." >&2
		return 1
		;;
	esac
}

# same_as_prd KEY HASH: whether HASH, the sha256 of the value dev's host reads for KEY, is the sha256 of KEY in
# $DOPPLER_PROJECT's prd config. Prints match or mismatch only.
same_as_prd() {
	local want
	want=$(doppler secrets get "$1" --project "$DOPPLER_PROJECT" --config prd --plain 2>/dev/null | sha256sum | cut -d' ' -f1)
	if [ -n "$2" ] && [ "$2" = "$want" ]; then echo "dev $1: match (prd's)"; else echo "dev $1: MISMATCH with prd's" >&2; return 1; fi
}
