#!/usr/bin/env bash
# Runs a command inside box.slice, the memory- and CPU-capped slice a box step sets up, as this user with
# this environment and groups. `sudo systemd-run --scope --uid` cannot do that on the runner: its sudo
# ignores -E, so the preset variables are lost, and --uid drops the docker group. Instead a root-owned
# scope is made in the slice, this shell moves into it, and the command runs from here.
#   .github/in-box.sh <command> [args...]
set -euo pipefail
unit="box-run-$$"
# The scope lives while its placeholder does; two hours outlasts any job, and the runner is discarded.
# Its stdio goes to /dev/null: an inherited stdout would hold a caller's pipe (`| tee`) open until it exits.
sudo systemd-run --scope --quiet --slice=box.slice --unit="$unit" sleep 7200 </dev/null >/dev/null 2>&1 &
dir="/sys/fs/cgroup/box.slice/$unit.scope"
for _ in $(seq 1 100); do [ -d "$dir" ] && break; sleep 0.1; done
[ -d "$dir" ] || { echo "in-box: $dir never appeared" >&2; exit 1; }
echo "$$" | sudo tee "$dir/cgroup.procs" >/dev/null
exec "$@"
