#!/usr/bin/env bash
# Checks version-only.sh calls a change version-only exactly when it moves the version and nothing else.
# Run by ci.yml's workflow-lint job.
set -uo pipefail
script="$(cd "$(dirname "$0")" && pwd)/version-only.sh"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cd "$dir" || exit 1
git init -q && git config user.email t@example.test && git config user.name t
printf '{\n  ".": "1.2.0-preview.9"\n}\n' > .release-please-manifest.json
printf 'image: app:1.2.0-preview.9\nreplicas: 1\n' > compose.yaml
printf '# Changelog\n' > CHANGELOG.md
git add -A && git commit -qm base && base=$(git rev-parse HEAD)
bad=0
expect() { # name want
	got=$("$script" "$base" "$(git rev-parse HEAD)" 2> /dev/null)
	if [ "$got" = "version_only=$2" ]; then echo "ok   $1"; else
		echo "FAIL $1: $got, want version_only=$2"
		bad=1
	fi
	git checkout -q "$base"
}
bump() { sed -i "s/1\.2\.0-preview\.9/1.2.0-preview.10/g" .release-please-manifest.json compose.yaml; }

git checkout -q --detach "$base"
bump && printf '## 1.2.0-preview.10\n' >> CHANGELOG.md && git commit -qam bump
expect "a bump that moves the version everywhere and adds a changelog entry is version-only" true

git checkout -q --detach "$base"
bump && sed -i 's/replicas: 1/replicas: 2/' compose.yaml && git commit -qam bump
expect "a bump that also changes a line of config is a full change" false

git checkout -q --detach "$base"
sed -i 's/replicas: 1/replicas: 2/' compose.yaml && git commit -qam change
expect "a change that leaves the version alone is a full change" false

git checkout -q --detach "$base"
bump && echo 'x' > new.sh && git add new.sh && git commit -qam bump
expect "a bump that adds a file is a full change" false

git checkout -q --detach "$base"
bump && git rm -q CHANGELOG.md && git commit -qam bump
expect "a bump that deletes the changelog is a full change" false

git checkout -q --detach "$base"
bump && sed -i 's/preview\.10/preview.10x/' compose.yaml && git commit -qam bump
expect "a bump whose other files name a different version is a full change" false

git checkout -q --detach "$base"
bump && chmod +x compose.yaml && git commit -qam bump
expect "a bump that also makes a file executable is a full change" false

git checkout -q --detach "$base"
bump && echo >> compose.yaml && git commit -qam bump
expect "a bump that also adds a blank line at the end of a file is a full change" false

got=$("$script" "$base" 0000000000000000000000000000000000000000 2> /dev/null)
if [ "$got" = version_only=false ]; then echo "ok   an unreadable head is a full change"; else
	echo "FAIL an unreadable head: $got"
	bad=1
fi
exit $bad
