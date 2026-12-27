#!/bin/bash
# switch.sh against stub docker, systemctl, systemd-run and watcher: what it leaves running, and what it answers.
set -u
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
mkdir -p "$work/bin" "$work/var/lib/currentbot-prd" "$work/usr/local/sbin"
new=aaaaaaaaaaaa old=bbbbbbbbbbbb
stub() { printf '#!/bin/bash\n%s\n' "$2" > "$work/bin/$1"; chmod +x "$work/bin/$1"; }
stub sleep ''
stub systemd-run 'exit 0'
stub systemctl '[ "$1" != is-active ]'
# The container runs what `current` names. It is healthy unless that image is the one in $SICK.
stub docker 'case "$1 $2" in
  "image inspect") echo "$REVISION" ;;
  "inspect -f") t=$(cat "$SWITCH_ROOT/var/lib/currentbot-prd/current")
    if [[ " $SICK " == *" $t "* ]]; then echo "unhealthy currentbot:$t"; else echo "healthy currentbot:$t"; fi ;;
esac'
cat > "$work/usr/local/sbin/currentbot-watch-release" <<'PY'
import os, sys
if sys.argv[1] == "result":
    print('{"state": "%s"}' % os.environ["WATCH"])
PY
bad=0
try() { # name, digest, revision, sick images, the watch's verdict, exit code, image left running, text in the last line
  echo $old > "$work/var/lib/currentbot-prd/current"
  out=$(SWITCH_ROOT=$work PATH=$work/bin:$PATH REVISION=$3 SICK=$4 WATCH=$5 bash "$here/switch.sh" "$2" 2>&1)
  rc=$?
  left=$(cat "$work/var/lib/currentbot-prd/current")
  if [ $rc = "$6" ] && [ "$left" = "$7" ] && [[ "$(tail -n 1 <<< "$out")" == *"$8"* ]]; then echo "ok   $1"; else
    bad=1; echo "FAIL $1: exit $rc, left $left"; echo "$out"
  fi
}
digest=sha256:$(printf 'c%.0s' {1..64})
commit=$new$(printf 'd%.0s' {1..28})
try "a healthy image stays"                    "$digest" "$commit" ""          "kept"        0 $new '"kept"'
try "one that never gets healthy goes back"    "$digest" "$commit" "$new"      "kept"        1 $old '"rolled back"'
try "neither image is healthy, and it says so" "$digest" "$commit" "$new $old" "kept"        1 $old '"rolled back, unhealthy"'
try "the watch went back"                      "$digest" "$commit" ""          "rolled back" 1 $new '"rolled back"'
try "an image that names no commit is refused" "$digest" ""        ""          "kept"        3 $old REFUSED
try "a tag instead of a digest is refused"     "$new"    "$commit" ""          "kept"        3 $old REFUSED
rm "$work/usr/local/sbin/currentbot-watch-release"
try "no watcher on the host is a refusal"      "$digest" "$commit" ""          "kept"        3 $old REFUSED
exit $bad
