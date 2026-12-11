"""Each second, every container's anonymous and file memory in box.slice; a line when the box's total moves."""
import glob, os, subprocess, sys, time
names = {}
out = open(sys.argv[1], "w", buffering=1)
last_kill = -1
while True:
    row, total = [], {"anon": 0, "file": 0}
    for d in glob.glob("/sys/fs/cgroup/box.slice/docker-*.scope"):
        cid = os.path.basename(d)[7:-6]
        if cid not in names:
            names[cid] = subprocess.run(["docker", "inspect", "-f", "{{.Name}}", cid[:12]], capture_output=True, text=True).stdout.strip("/\n") or cid[:12]
        try:
            st = dict(l.split() for l in open(d + "/memory.stat"))
        except OSError:
            continue
        a, f = int(st["anon"]) >> 20, int(st["file"]) >> 20
        total["anon"] += a; total["file"] += f
        if a + f > 250:
            row.append(f"{names[cid]} anon={a} file={f}")
    ev = dict(l.split() for l in open("/sys/fs/cgroup/box.slice/memory.events"))
    cur = int(open("/sys/fs/cgroup/box.slice/memory.current").read()) >> 20
    out.write(f"{time.strftime('%H:%M:%S')} box={cur} anon={total['anon']} file={total['file']} oom={ev['oom']} kills={ev['oom_kill']} | {' ; '.join(sorted(row))}\n")
    time.sleep(1)
