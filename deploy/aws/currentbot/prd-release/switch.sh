#!/bin/bash
# Puts one image on the production bot, watches it, and goes back by itself. The currentbot-prd-release document runs this
# on the host, as root, with a digest and nothing else.
#   switch.sh sha256:<64 hex>
# The last line is the watch's record, as JSON. Exit 0: the new image is healthy and stayed. 1: the previous one is back,
# or neither is healthy. 3: refused, and nothing changed.
set -u
digest=${1:-}
bot=currentbot-prd
image=ghcr.io/currentai-org/currentbot@$digest
root=${SWITCH_ROOT:-} # a folder in switch.test.sh, empty on the host
current=$root/var/lib/$bot/current
watcher=$root/usr/local/sbin/currentbot-watch-release

refuse() { echo "REFUSED $1; nothing changed"; exit 3; }
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || refuse "that is not a digest"
[ -f "$current" ] || refuse "this host does not run $bot"
# pin-prd.sh in the bot's repository installs it. Without it a bad image would stay.
[ -f "$watcher" ] || refuse "the release watcher is not on this host"
docker pull -q "$image" > /dev/null || refuse "the image could not be pulled"
# The commit it was built from, which ci.yml writes in the image. The unit starts currentbot:<its first 12 characters>.
new=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image" | cut -c1-12)
[[ "$new" =~ ^[0-9a-f]{12}$ ]] || refuse "the image does not name its commit"
docker tag "$image" "currentbot:$new" || refuse "the image could not be tagged"

# A watch of an earlier release ends here, so it can't switch the image under this one.
systemctl stop "$bot-watch.service" 2> /dev/null
old=$(cat "$current")
python3 "$watcher" before --bot "$bot" > /dev/null || refuse "the running bot could not be measured"

# Up to 3 minutes for a healthy container on that image.
start() {
  echo "$1" > "$current"
  systemctl restart "$bot"
  local state=
  for _ in $(seq 1 36); do
    sleep 5
    state=$(docker inspect -f '{{.State.Health.Status}} {{.Config.Image}}' "$bot" 2> /dev/null)
    [ "$state" = "healthy currentbot:$1" ] && return 0
  done
  echo "$1 is not healthy: ${state:-no container}"
  return 1
}

if ! start "$new"; then
  if start "$old"; then after="rolled back"; else after="rolled back, unhealthy"; fi
  echo "{\"image\": \"$new\", \"previous\": \"$old\", \"state\": \"$after\", \"why\": \"it was not healthy within 3 minutes\"}"
  exit 1
fi
echo "$new is healthy, was $old"
# Its own unit, so it goes on, and can go back, when whoever sent this command is gone.
systemd-run --quiet --collect --unit="$bot-watch" python3 "$watcher" watch --bot "$bot" --new "$new" --old "$old" \
  || { echo '{"state": "not watched"}'; exit 1; }
# 30 minutes, and up to 3 more to go back.
for _ in $(seq 1 140); do
  systemctl is-active --quiet "$bot-watch.service" || break
  sleep 15
done
last=$(python3 "$watcher" result --bot "$bot")
echo "$last"
[[ "$last" == *'"state": "kept"'* ]]
