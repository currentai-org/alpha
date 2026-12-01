#!/usr/bin/env python3
"""The stand-up packet's commands, as the rehearsal runs them.

Every command docs/aws-org-standup.md asks someone to run sits in a fenced block opened with ```sh <id>. This lists
those blocks, or prints one with its <placeholders> replaced, so the rehearsal runs the doc's own text and nothing
else: an action the doc does not show is a gap in the doc, not something to add here.

  doc-blocks.py list DOC                       id and line of every block
  doc-blocks.py render DOC ID VALUES.json      the block, placeholders replaced; exit 2 if any is left unfilled

VALUES.json maps a placeholder's name, without its angle brackets, to its text. A value may be empty.
"""
import json
import re
import sys

FENCE = re.compile(r"^(?P<indent> *)```sh (?P<id>[a-z0-9-]+)\s*$")
PLACEHOLDER = re.compile(r"<([a-z][a-z0-9-]*)>")
LOOSE = re.compile(r"<[A-Za-z][A-Za-z0-9 _.-]*>")


def blocks(path):
    out, current = {}, None
    with open(path, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            line = line.rstrip("\n")
            if current is None:
                m = FENCE.match(line)
                if m:
                    current = {"id": m["id"], "line": n, "indent": len(m["indent"]), "text": []}
                    if current["id"] in out:
                        sys.exit(f"{path}:{n}: block {current['id']} appears twice")
                continue
            if line.strip() == "```":
                out[current["id"]] = current
                current = None
                continue
            pad = current["indent"]
            if line[:pad].strip():
                sys.exit(f"{path}:{n}: block {current['id']} has a line indented less than its fence")
            current["text"].append(line[pad:])
    if current is not None:
        sys.exit(f"{path}:{current['line']}: block {current['id']} is never closed")
    return out


def main(argv):
    if len(argv) >= 2 and argv[0] == "list":
        for b in blocks(argv[1]).values():
            print(f"{b['id']}\t{b['line']}")
        return 0
    if len(argv) == 4 and argv[0] == "render":
        doc, bid, values_path = argv[1:]
        found = blocks(doc)
        if bid not in found:
            print(f"no block {bid} in {doc}", file=sys.stderr)
            return 2
        with open(values_path, encoding="utf-8") as f:
            values = json.load(f)
        text = "\n".join(found[bid]["text"]) + "\n"
        missing = sorted({m for m in PLACEHOLDER.findall(text) if m not in values})
        if missing:
            print(f"block {bid}: no value for " + ", ".join(f"<{m}>" for m in missing), file=sys.stderr)
            return 2
        # A placeholder the pattern above cannot name (a space in it, a capital) would reach the shell as a redirect.
        odd = sorted(set(LOOSE.findall(text)) - {f"<{m}>" for m in PLACEHOLDER.findall(text)})
        if odd:
            print(f"block {bid}: unnamed placeholder " + ", ".join(odd) + "; name it <lower-case-words>", file=sys.stderr)
            return 2
        sys.stdout.write(PLACEHOLDER.sub(lambda m: str(values[m[1]]), text))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
