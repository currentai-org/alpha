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

# serious REVIEW_FILE prints how many of a local-mode review's findings the model's title does not call minor. A
# finding's title is a bold line of its own below the focus areas heading. A security concern beside no counted
# finding is one. The status counts the same way (outcome.sh serious).
serious() {
	local f=$1
	if [ ! -s "$f" ]; then
		echo unknown
		return
	fi
	awk '/Recommended focus areas for review/ { areas = 1 }
		areas && /^\*\*.+\*\* *$/ && tolower($0) !~ /^\*\*minor[^a-z]/ { n++ }
		/Security concerns/ && !/No security/ { sec = 1 }
		END { print (n ? n : sec + 0) }' "$f"
}
