#!/bin/bash
# Offline test of the host scripts: renders host-setup.sh.tftpl, extracts currentbot-run and currentbot-reboot-check,
# and runs them with stub mountpoint, docker, aws, needs-restarting and systemctl on PATH. Run: ./test-host-scripts.sh
set -euo pipefail
cd "$(dirname "$0")"
PWD_SRC=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/tf"
(cd "$work/tf" && echo 'templatefile("'"$PWD_SRC"'/host-setup.sh.tftpl", { data_vol = "vol0", region = "r", prefix = "/p", secrets = "A B", bucket = "b" })' |
  tofu console -no-color) | sed -e '1{/^<<EOT$/d}' -e '/^EOT$/d' > "$work/rendered.sh"
# Pull a heredoc body out by its terminator word.
extract() { awk -v t="$1" '$0 ~ "<<.'"'"'?" t "'"'"'?$" {on=1; next} $0 == t {on=0} on' "$work/rendered.sh"; }
extract RUN > "$work/run.sh"; extract RBT > "$work/reboot.sh"
mkdir "$work/bin"
sed -i "s#/var/lib/currentbot/current#$work/current#; s#/run/currentbot#$work/run#g" "$work/run.sh"
echo tag123 > "$work/current"
cat > "$work/bin/docker" <<'S'
#!/bin/bash
echo "docker $*" >> "$STUBLOG"
S
# get-parameter: a JSON string with --output json (how currentbot-run reads a secret), plain text otherwise.
cat > "$work/bin/aws" <<'S'
#!/bin/bash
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
check "run: mount missing -> exit 3" "$rc" 3
check "run: mount missing -> message" "$(grep -c 'not a mounted volume' "$work/err")" 1
check "run: mount missing -> docker untouched" "$(wc -c < "$STUBLOG")" 0
: > "$STUBLOG"; rc=0; MP_RC=0 bash "$work/run.sh" || rc=$?
check "run: mounted -> proceeds to docker create and start" "$(grep -c -E '^docker (create|start)' "$STUBLOG")" 2
: > "$STUBLOG"; NR_RC=1 bash "$work/reboot.sh" >/dev/null
check "reboot: needs-restarting 1 -> reboots" "$(grep -c 'systemctl reboot' "$STUBLOG")" 1
: > "$STUBLOG"; NR_RC=0 bash "$work/reboot.sh" >/dev/null
check "reboot: needs-restarting 0 -> no reboot" "$(wc -c < "$STUBLOG")" 0
: > "$STUBLOG"; NR_RC=2 bash "$work/reboot.sh" >/dev/null
check "reboot: needs-restarting error -> no reboot" "$(wc -c < "$STUBLOG")" 0
exit $fail
