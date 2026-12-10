# shellcheck shell=bash
# Sourced by replay.sh and replay-grade.test.sh.
#
# flagged REVIEW_FILE prints yes when PR-Agent's review names a focus area or a security concern, no when it says
# "No major issues detected" and names no security concern, and unknown when the file is missing, empty, or reads as
# neither (a review that never finished). The markers are the ones PR-Agent 0.50.0 writes in its review table.
flagged() {
	local f=$1
	if [ ! -s "$f" ]; then
		echo unknown
		return
	fi
	if grep -q -i 'Recommended focus areas for review' "$f"; then
		echo yes
	elif grep -q -i 'security concerns' "$f" && ! grep -q -i 'No security concerns identified' "$f"; then
		echo yes
	elif grep -q -i 'No major issues detected' "$f"; then
		echo no
	else
		echo unknown
	fi
}
