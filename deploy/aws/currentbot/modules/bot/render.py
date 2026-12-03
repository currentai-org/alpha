"""Renders host-setup.sh.tftpl the way OpenTofu's templatefile does, for the values this template takes.

    render.py TEMPLATE [--run] name=value...

With --run, only the run script's body (what release.sh run-script installs). Every ${name} in the output must have a
value; any other stops here rather than reaching the host unrendered. $${ is a literal ${.
"""
import re
import sys

args = sys.argv[1:]
path = args.pop(0)
run = "--run" in args
vals = dict(a.split("=", 1) for a in args if a != "--run")
t = open(path).read()
if run:
    t = t.split("cat > /usr/local/sbin/${bot}-run <<'RUN'\n", 1)[1].split("\nRUN\n", 1)[0] + "\n"
t = t.replace("$${", "\0")
left = set(re.findall(r"\$\{([^}]*)\}", t)) - set(vals)
if left:
    sys.exit("unrendered template values: " + ", ".join(sorted(left)))
t = re.sub(r"\$\{([a-z_]+)\}", lambda m: vals[m.group(1)], t)
sys.stdout.write(t.replace("\0", "${"))
