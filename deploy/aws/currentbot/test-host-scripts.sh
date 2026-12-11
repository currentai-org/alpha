#!/bin/bash
# Offline test of the host scripts: renders modules/bot/host-setup.sh.tftpl for currentbot-dev, checks render.py gives
# what OpenTofu gives, extracts currentbot-dev-run and currentbot-dev-reboot-check, runs them with stub mountpoint, docker, aws, needs-restarting and systemctl on PATH, and checks the security-update and reboot settings. Run: ./test-host-scripts.sh
set -euo pipefail
cd "$(dirname "$0")"
PWD_SRC=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/tf"
(cd "$work/tf" && echo 'templatefile("'"$PWD_SRC"'/modules/bot/host-setup.sh.tftpl", { data_vol = "vol0", region = "r", prefix = "/p", secrets = "A B", optional = "B", bucket = "b", bot = "currentbot-dev", log_group = "/currentbot/dev", heartbeat_ns = "Currentbot" })' |
  tofu console -no-color) | sed -e '1{/^<<EOT$/d}' -e '/^EOT$/d' > "$work/rendered.sh"
python3 modules/bot/render.py modules/bot/host-setup.sh.tftpl data_vol=vol0 region=r prefix=/p secrets="A B" optional="B" bucket=b \
  bot=currentbot-dev log_group=/currentbot/dev heartbeat_ns=Currentbot > "$work/render-py.sh"
# Pull a heredoc body out by its terminator word.
extract() { awk -v t="$1" '$0 ~ "<<.'"'"'?" t "'"'"'?$" {on=1; next} $0 == t {on=0} on' "$work/rendered.sh"; }
extract RUN > "$work/run.sh"; extract RBT > "$work/reboot.sh"; extract BEAT > "$work/beat.sh"
mkdir "$work/bin"
sed -i "s#/var/lib/currentbot-dev/current#$work/current#; s#/run/currentbot-dev#$work/run#g" "$work/run.sh"
echo tag123 > "$work/current"
cat > "$work/bin/docker" <<'S'
#!/bin/bash
echo "docker $*" >> "$STUBLOG"
[ "$1" != inspect ] || { [ -n "${HEALTH:-}" ] && echo "$HEALTH" || exit 1; }
S
# get-parameter: a JSON string with --output json (how currentbot-run reads a secret), plain text otherwise. A name in
# NOTFOUND fails as a parameter that does not exist; one in DENIED, as a read this host may not make.
cat > "$work/bin/aws" <<'S'
#!/bin/bash
echo "aws $*" >> "$STUBLOG"
for n in ${NOTFOUND:-}; do case " $* " in *" /p/$n "*) echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter /p/$n not found." >&2; exit 254 ;; esac; done
for n in ${DENIED:-}; do case " $* " in *" /p/$n "*) echo "An error occurred (AccessDeniedException) when calling the GetParameter operation" >&2; exit 254 ;; esac; done
case " $* " in *" --output json "*) echo '"v"' ;; *) echo v ;; esac
S
cat > "$work/bin/mountpoint" <<'S'
#!/bin/bash
exit "${MP_RC:-0}"
S
cat > "$work/bin/needs-restarting" <<'S'
#!/bin/bash
exit "${NR_RC:-0}"
S
cat > "$work/bin/systemctl" <<'S'
#!/bin/bash
echo "systemctl $*" >> "$STUBLOG"
S
chmod +x "$work"/bin/*
export STUBLOG="$work/log" PATH="$work/bin:$PATH"
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got $2, want $3)"; fail=1; fi; }

: > "$STUBLOG"; rc=0; MP_RC=1 bash "$work/run.sh" 2>"$work/err" || rc=$?
# The console prints one blank line after the heredoc that is not part of the value.
check "render.py renders the template as OpenTofu does" "$(sed '$ {/^$/d}' "$work/rendered.sh" | cmp -s - "$work/render-py.sh" && echo same)" same
# What run-script and release-script install on an older host: each section alone, as OpenTofu renders it.
for w in RUN REL; do
  python3 modules/bot/render.py modules/bot/host-setup.sh.tftpl --section "$w" region=r prefix=/p secrets="A B" optional="B" \
    bucket=b bot=currentbot-dev log_group=/currentbot/dev > "$work/section.sh"
  check "render.py --section $w is that script as OpenTofu renders it" "$(extract "$w" | cmp -s - "$work/section.sh" && echo same)" same
done
check "run: mount missing -> exit 3" "$rc" 3
check "run: mount missing -> message" "$(grep -c 'not a mounted volume' "$work/err")" 1
check "run: mount missing -> docker untouched" "$(wc -c < "$STUBLOG")" 0
: > "$STUBLOG"; rc=0; MP_RC=0 bash "$work/run.sh" || rc=$?
check "run: mounted -> proceeds to docker create and start" "$(grep -c -E '^docker (create|start)' "$STUBLOG")" 2
# Logs leave the host: the container writes to its CloudWatch log group, never blocking on it.
check "logs: the container uses the awslogs driver and its group" \
  "$(grep -c -E '^docker create .*--log-driver awslogs .*awslogs-group=/currentbot/dev .*mode=non-blocking' "$STUBLOG")" 1
# An optional secret (B) that does not exist is left out; a required one (A), or an optional one the host may not read,
# stops the start by name.
: > "$STUBLOG"; rc=0; NOTFOUND=B bash "$work/run.sh" 2>"$work/err" || rc=$?
check "run: optional secret not set -> still starts" "$rc $(grep -c -E '^docker (create|start)' "$STUBLOG")" "0 2"
check "run: optional secret not set -> says so" "$(grep -c '/p/B is not set; it is optional' "$work/err")" 1
: > "$STUBLOG"; rc=0; NOTFOUND=A bash "$work/run.sh" 2>"$work/err" || rc=$?
check "run: required secret not set -> exit 1, named, docker untouched" \
  "$rc $(grep -c 'cannot read /p/A' "$work/err") $(grep -c '^docker' "$STUBLOG")" "1 1 0"
: > "$STUBLOG"; rc=0; DENIED=B bash "$work/run.sh" 2>"$work/err" || rc=$?
check "run: optional secret unreadable -> exit 1, named" "$rc $(grep -c 'cannot read /p/B' "$work/err")" "1 1"
# The heartbeat: 1 only for a healthy container; 0 for unhealthy, starting or none at all.
for h in healthy:1 unhealthy:0 starting:0 :0; do
  : > "$STUBLOG"; HEALTH=${h%%:*} bash "$work/beat.sh"
  check "beat: health '${h%%:*}' -> Healthy ${h##*:}" \
    "$(grep -c -E "^aws cloudwatch put-metric-data .*--namespace Currentbot --metric-name Healthy --dimensions Bot=currentbot-dev .*--value ${h##*:}$" "$STUBLOG")" 1
done
check "beat: its timer is enabled" "$(grep -cx 'systemctl enable --now currentbot-dev-beat.timer' "$work/rendered.sh")" 1
: > "$STUBLOG"; NR_RC=1 bash "$work/reboot.sh" >/dev/null
check "reboot: needs-restarting 1 -> reboots" "$(grep -c 'systemctl reboot' "$STUBLOG")" 1
: > "$STUBLOG"; NR_RC=0 bash "$work/reboot.sh" >/dev/null
check "reboot: needs-restarting 0 -> no reboot" "$(wc -c < "$STUBLOG")" 0
: > "$STUBLOG"; NR_RC=2 bash "$work/reboot.sh" >/dev/null
check "reboot: needs-restarting error -> no reboot" "$(wc -c < "$STUBLOG")" 0
# Security updates and reboot safety, read from the rendered first-boot script: dnf-automatic applies security fixes
# daily from the latest release, the reboot check runs once a day in a quiet window, and after a reboot the bot
# service and its heal timer come back by themselves.
extract CONF > "$work/automatic.conf"
check "updates: dnf-automatic applies security fixes only" \
  "$(grep -cxE 'upgrade_type = security|apply_updates = yes' "$work/automatic.conf")" 2
check "updates: dnf follows the latest release, not the AMI's" "$(grep -cx 'mkdir -p /etc/dnf/vars && echo latest > /etc/dnf/vars/releasever' "$work/rendered.sh")" 1
check "updates: the dnf-automatic timer is enabled" "$(grep -cx 'systemctl enable --now dnf-automatic.timer' "$work/rendered.sh")" 1
check "reboot: the check runs daily at 04:00 UTC" "$(extract UNIT | grep -cx 'OnCalendar=\*-\*-\* 04:00:00 UTC')" 1
check "reboot: its timer is enabled" "$(grep -cx 'systemctl enable --now currentbot-dev-reboot-check.timer' "$work/rendered.sh")" 1
check "reboot: the bot service starts again at boot" "$(grep -cx 'systemctl enable currentbot-dev.service' "$work/rendered.sh")" 1
check "reboot: the heal timer starts again at boot" "$(grep -cx 'systemctl enable --now currentbot-dev-heal.timer' "$work/rendered.sh")" 1
exit $fail
