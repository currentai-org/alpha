#!/usr/bin/env bash
# selfhost-readme-walk.sh runs a README command that spans lines with trailing backslashes as one
# command, as a shell does when the block is pasted. Split, its continuation lines run on their own.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cat > "$dir/README.md" <<'MD'
<!-- readme-walk:start -->
```sh
git clone https://github.com/currentai-org/alpha.git
printf 'A=\nB=\n' > .env.example
sed -e "s/^A=.*/A=1/" \
  -e "s/^B=.*/B=2/" .env.example > .env
```
<!-- readme-walk:end -->
<!-- readme-walk-answer:start -->
```sh
grep -qx B=2 .env
```
<!-- readme-walk-answer:end -->
MD
out=$(WALK_EXTRACT_ONLY=1 "$here/selfhost-readme-walk.sh" "$dir/README.md")
bash -n <<<"$out" || { echo "FAIL the extracted script does not parse"; exit 1; }
n=$(grep -c 'sed -e "s/^A=.\*/A=1/" *-e "s/^B=.\*/B=2/" .env.example > .env;' <<<"$out" || true)
[ "$n" = 1 ] || { echo "FAIL the continued sed is not one command:"; grep -n 'sed\|-e ' <<<"$out"; exit 1; }
echo "ok   a backslash-continued command runs as one"
