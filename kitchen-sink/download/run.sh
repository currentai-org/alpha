#!/usr/bin/env bash
# Get a tested set of blocks without building anything. README.md beside this file explains both steps.
#
#   ./run.sh pull local-inference-demo ./bundle    # online; add --dry-run to see the list first
#   ./run.sh load ./bundle                         # on the machine that will run it, online or not
#
# pull needs Node and `pnpm install` in web/. load needs only Docker, and travels in the bundle.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cmd=${1:-}
case "$cmd" in
	load)
		shift
		exec bash "$here/load.sh" "$@"
		;;
	pull) shift ;;
	*)
		sed -n '2,7p' "${BASH_SOURCE[0]}" >&2
		exit 2
		;;
esac
web="$here/../../web"
[ -x "$web/node_modules/.bin/vite-node" ] || {
	echo "pull: run 'pnpm install --frozen-lockfile' in web/ first" >&2
	exit 1
}
caller=$PWD
# Node's fetch ignores HTTPS_PROXY unless this is set.
if [ -n "${HTTPS_PROXY:-${https_proxy:-}}" ]; then
	export NODE_USE_ENV_PROXY=1 NODE_OPTIONS="${NODE_OPTIONS:-} --disable-warning=UNDICI-EHPA"
fi
cd "$web"
exec node_modules/.bin/vite-node --config "$here/vite.config.mjs" --options.transformMode.ssr='/.*/' src/lib/kitchenSink/pullMain.ts -- "$caller" "$@"
