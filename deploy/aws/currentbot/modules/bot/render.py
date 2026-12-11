"""Renders host-setup.sh.tftpl the way OpenTofu's templatefile does, for the values this template takes.

    render.py TEMPLATE [--section WORD] name=value...

With --section, only the body of the host script whose heredoc ends with WORD: RUN for ${bot}-run (what release.sh
run-script installs), REL for ${bot}-release (what release-script installs). Every ${name} in the output must have a
value; any other stops here rather than reaching the host unrendered. $${ is a literal ${.
"""
import re
import sys

args = sys.argv[1:]
path = args.pop(0)
section = None
if "--section" in args:
    i = args.index("--section")
    section = args[i + 1]
    del args[i : i + 2]
vals = dict(a.split("=", 1) for a in args)
t = open(path).read()
if section:
    w = re.escape(section)
    m = re.search(r"^cat > /usr/local/sbin/\$\{bot\}-[a-z-]+ <<'" + w + r"'\n(.*?\n)" + w + r"\n", t, re.S | re.M)
    if not m:
        sys.exit(f"no host script ending with {section} in {path}")
    t = m.group(1)
t = t.replace("$${", "\0")
left = set(re.findall(r"\$\{([^}]*)\}", t)) - set(vals)
if left:
    sys.exit("unrendered template values: " + ", ".join(sorted(left)))
t = re.sub(r"\$\{([a-z_]+)\}", lambda m: vals[m.group(1)], t)
sys.stdout.write(t.replace("\0", "${"))
