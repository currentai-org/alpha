#!/usr/bin/env python3
"""Runs one of the packet's command blocks as the person it names would: at a terminal, in their shell.

  operator-shell.py SESSION_DIR REPO_ROOT BLOCK_FILE

The block runs in OPERATOR_BASH (default: the first bash on PATH), with a pseudo-terminal on stdin and stdout, so the
step scripts ask for their typed "yes" as they do for a person. This answers that one prompt, and only it, with
"yes". Any other prompt left waiting fails the block: the packet gave no answer for it.

A step's blocks share a session, as one terminal would: the next block starts with the variables the last one
exported and in the directory it ended in. The first block of a session starts at REPO_ROOT. A block stops at its
first failing command, where a person reading the output would stop too.

With OPERATOR_CHECK=1 the block runs with no terminal and leaves the session as it found it: that is the packet's
own way to check a step without applying it (Appendix B), and the rehearsal's checks use it.

Exits with the block's status, or 124 when a prompt went unanswered.
"""
import os
import pty
import re
import select
import shlex
import subprocess
import sys
import time

APPLY_PROMPT = "Type yes to apply: "
ANSI = re.compile(rb"\x1b\[[0-9;?]*[A-Za-z]")
# A line left open, ending as a question does, with nothing printed for this long, is a prompt nobody will answer.
PROMPT_TAIL = re.compile(r"(\?|:|\]|>) ?$")
IDLE_PROMPT_S = int(os.environ.get("OPERATOR_PROMPT_IDLE_S", "300"))


def main(session, root, block):
    os.makedirs(session, mode=0o700, exist_ok=True)
    env_file = os.path.join(session, "env")
    pwd_file = os.path.join(session, "pwd")
    start = open(pwd_file).read().strip() if os.path.exists(pwd_file) else root
    check = os.environ.get("OPERATOR_CHECK") == "1"
    wrapper = os.path.join(session, "check.sh" if check else "run.sh")
    with open(wrapper, "w") as w:
        if os.path.exists(env_file):
            w.write(f". {shlex.quote(env_file)}\n")
        w.write(f"cd {shlex.quote(start)} || exit 1\n")
        w.write("set -e\n")
        if not check:
            w.write(f"trap 'export -p > {shlex.quote(env_file)}; pwd > {shlex.quote(pwd_file)}' EXIT\n")
        w.write(f". {shlex.quote(block)}\n")
    bash = os.environ.get("OPERATOR_BASH", "bash")
    if check:
        return subprocess.run([bash, wrapper], stdin=subprocess.DEVNULL).returncode

    pid, fd = pty.fork()
    if pid == 0:
        os.execvp(bash, [bash, wrapper])

    tail, last_out, answered, status = "", time.monotonic(), 0, None
    out = sys.stdout.buffer
    while True:
        ready, _, _ = select.select([fd], [], [], 5)
        if ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b""
            if not data:
                break
            out.write(data)
            out.flush()
            last_out = time.monotonic()
            tail = (tail + ANSI.sub(b"", data).decode("utf-8", "replace"))[-400:]
            if tail.endswith(APPLY_PROMPT):
                os.write(fd, b"yes\n")
                answered += 1
                out.write(b"[operator-shell: typed yes]\n")
                tail = ""
            continue
        line = tail.rsplit("\n", 1)[-1]
        if line.strip() and PROMPT_TAIL.search(line) and time.monotonic() - last_out > IDLE_PROMPT_S:
            out.write(f"\n[operator-shell: no answer in the packet for the prompt {line.strip()!r}]\n".encode())
            os.kill(pid, 15)
            os.waitpid(pid, 0)
            return 124
    _, status = os.waitpid(pid, 0)
    return os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else status >> 8


if __name__ == "__main__":
    if len(sys.argv) != 4:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    sys.exit(main(*sys.argv[1:]))
