"""Offline tests for the sandbox service's own routes and helpers: auth and the principal, account deletion and
merge, the artifact download, the bubblewrap profile, the store, health and metrics. No network.

Several tests change module-level config on `app` and restore it inline, mirroring the code's globals."""
import errno
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import app
import pytest
import store as store_mod
from fastapi import HTTPException


def _built_seccomp(tmp_path) -> Path | None:
    """The real filter, compiled from deploy/seccomp/gen.c, or None where gcc or libseccomp is missing."""
    gen = Path(__file__).resolve().parent.parent / "deploy" / "seccomp" / "gen.c"
    exe, out = tmp_path / "gen", tmp_path / "seccomp.bpf"
    if not shutil.which("cc") or not Path("/usr/include/seccomp.h").exists():
        return None
    r = subprocess.run(["cc", "-O2", "-o", str(exe), str(gen), "-lseccomp"], capture_output=True, check=False)
    if r.returncode != 0 or subprocess.run([str(exe), str(out)], check=False).returncode != 0:
        return None
    return out


def _stat_identity(p):
    st = os.stat(str(p))
    return st.st_dev, st.st_ino


def test_the_sandbox_rations_as_well_as_namespaces(monkeypatch, tmp_path):
    """bwrap isolates; it does not budget. --unshare-pid is a private PID namespace, not a process limit,
    and a --tmpfs with no --size defaults to half of RAM and is writable — so the six mounts that exist to
    HIDE /home, /var and friends were also six unbounded RAM-backed filesystems. Either gap kills a 1GB
    machine from a prompt: a fork bomb, or `dd if=/dev/zero of=/var/x`."""
    monkeypatch.setattr(app, "SANDBOX", "bwrap")
    argv = app._sandbox_prefix(str(tmp_path))
    joined = " ".join(argv)

    # Every masking tmpfs is sized. Checking the COUNT, not just presence — one unsized mount is a
    # complete bypass of the others, and they are emitted in a loop where it is easy to size only the first.
    assert joined.count("--tmpfs") == joined.count("--size"), \
        f"every --tmpfs needs its own --size; got {joined.count('--tmpfs')} vs {joined.count('--size')}"
    assert "--tmpfs" in joined, "the masking mounts must still exist"

    if shutil.which("prlimit"):
        assert argv[0].endswith("prlimit"), "limits must wrap the sandbox, not sit inside it"
        assert f"--nproc={app.RLIMIT_NPROC}" in argv and "--core=0" in argv
        nxt = argv[argv.index("--") + 1:]
        if app._seccomp_ready():   # the one-line loader that hands bwrap its filter fd sits between them
            assert nxt[:3] == ["/bin/sh", "-c", 'exec "$@" 9<"$0"'], "prlimit must exec the seccomp loader"
            nxt = nxt[4:]
        assert nxt[0].endswith("bwrap"), "prlimit must exec bwrap, with nothing else in between"
    # RLIMIT_AS is deliberately absent — a real turn's peak address space exceeds the machine's RAM, so any
    # cap that would prevent an OOM also kills legitimate work. Asserted so nobody
    # "fixes" its absence without re-measuring.
    assert not any(a.startswith("--as") for a in argv), \
        "RLIMIT_AS caps virtual reservations, not residency — see _rlimit_prefix before adding it"

    monkeypatch.setattr(app, "RLIMIT_ENABLED", False)
    assert not app._sandbox_prefix(str(tmp_path))[0].endswith("prlimit"), "AGENT_RLIMITS=0 turns it off"


def test_the_sandbox_python_can_write_and_read_an_excel_file(tmp_path):
    """Code asked for an Excel file needs pandas' Excel writer and reader at import. The bwrap sandbox runs on
    the image's Python, installed from requirements.txt, which this venv installs too."""
    import pandas as pd
    path = tmp_path / "totals.xlsx"
    pd.DataFrame({"tipo": ["mensal", "anual"], "total": [1299.53, 986.8]}).to_excel(path, index=False)
    back = pd.read_excel(path)
    assert back["total"].tolist() == [1299.53, 986.8]


def test_the_sandbox_python_can_put_a_chart_in_excel_word_and_pdf(tmp_path):
    """The office formats the sandbox's code is expected to write, each carrying a chart itself, not just
    existing: an xlsx with a chart part, a Word file and a PDF with a matplotlib image."""
    import zipfile

    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from docx import Document
    from docx.shared import Inches
    from openpyxl import Workbook
    from openpyxl.chart import BarChart, Reference
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    wb = Workbook()
    ws = wb.active
    for row in [("mese", "media"), ("luglio", 7.5), ("agosto", 8.25)]:
        ws.append(row)
    chart = BarChart()
    chart.add_data(Reference(ws, min_col=2, min_row=1, max_row=3), titles_from_data=True)
    ws.add_chart(chart, "D2")
    xlsx = tmp_path / "medie.xlsx"
    wb.save(xlsx)
    assert any(n.startswith("xl/charts/") for n in zipfile.ZipFile(xlsx).namelist())

    png = tmp_path / "familles.png"
    plt.bar(["septembre", "octobre"], [457, 500])
    plt.savefig(png)
    doc = Document()
    doc.add_paragraph("Note au conseil municipal")
    doc.add_picture(str(png), width=Inches(4))
    docx_path = tmp_path / "note.docx"
    doc.save(docx_path)
    assert any(n.startswith("word/media/") for n in zipfile.ZipFile(docx_path).namelist())

    pdf = tmp_path / "note.pdf"
    c = canvas.Canvas(str(pdf), pagesize=A4)
    c.drawString(72, 800, "Note au conseil municipal")
    c.drawImage(str(png), 72, 400, width=400, height=300)
    c.save()
    body = pdf.read_bytes()
    assert body.startswith(b"%PDF") and b"/Subtype /Image" in body


def test_require_account_is_on_unless_turned_off_or_in_the_dev_bypass():
    """A deployment that sets nothing refuses guests; only AGENT_REQUIRE_ACCOUNT=0 or the
    dev auth bypass turns that off. Read at import, so each case imports app in a fresh interpreter."""
    import subprocess
    def read(**env):
        base = {k: v for k, v in os.environ.items() if k not in ("AGENT_REQUIRE_ACCOUNT", "AGENT_AUTH_DISABLED")}
        out = subprocess.run([sys.executable, "-c", "import app; print(app.REQUIRE_ACCOUNT)"],
                             cwd=os.path.dirname(__file__), env={**base, "AGENT_DB_PATH": ":memory:", **env},
                             capture_output=True, text=True, check=True)
        return out.stdout.strip().splitlines()[-1]
    assert read() == "True"
    assert read(AGENT_REQUIRE_ACCOUNT="0") == "False"
    assert read(AGENT_AUTH_DISABLED="1") == "False"


def test_a_subject_is_namespaced_under_its_caller_and_cannot_escape():
    """X-Agent-Subject is self-asserted, so the ONE property that has to hold is that no value of it can
    address another caller's namespace. Everything else about it is telemetry."""
    assert app._principal("alice", None) == "alice", "no header -> unchanged, byte-identical to before"
    assert app._principal("alice", "  ") == "alice", "whitespace-only -> no subject, not `alice/`"
    assert app._principal("alice", "s-42") == "alice/s-42", "named subject -> namespaced principal"
    assert app._caller_of("alice/s-42") == "alice", "the caller half is recoverable"
    assert app._caller_of("alice") == "alice", "and is the whole thing when no subject was named"
    # The escape attempts. `/` is the namespace separator, so it must not survive sanitisation; if it did,
    # `bob/x` as a subject would make alice's principal `alice/bob/x`, whose _caller_of is still alice —
    # but store prefix-matching would then also fold it under a caller named `alice/bob`.
    for hostile in ("bob", "../bob", "/bob", "a/b/c", "alice/../bob", "%", "_", "'; DROP TABLE tasks--"):
        p = app._principal("alice", hostile)
        assert app._caller_of(p) == "alice", f"{hostile!r} escaped its caller -> {p!r}"
        assert p.count("/") <= 1, f"{hostile!r} produced a nested namespace -> {p!r}"
    assert app._principal("alice", "/") == "alice", "a subject that sanitises to nothing is no subject"
    long = app._principal("alice", "x" * 500)
    assert len(long) <= len("alice/") + app.SUBJECT_MAX_CHARS, "bounded — it is a sqlite key and a log field"


def test_the_sandbox_loads_the_syscall_filter_and_its_own_user_namespace(monkeypatch, tmp_path):
    """The prefix opens the filter as fd 9 for bwrap, gives the sandbox a user namespace of its
    own with nesting disabled, and a required sandbox with no filter file refuses rather than runs open."""
    if not shutil.which("bwrap"):
        pytest.skip("bwrap not installed")
    monkeypatch.setattr(app, "SANDBOX", "bwrap")
    bpf = tmp_path / "f.bpf"
    bpf.write_bytes(b"\0" * 8)
    monkeypatch.setattr(app, "SECCOMP_PATH", str(bpf))
    pre = app._sandbox_prefix(str(tmp_path))
    i = pre.index('exec "$@" 9<"$0"')
    assert pre[i + 1] == str(bpf), "the loader opens the configured filter file"
    assert pre[pre.index("--seccomp") + 1] == "9", "bwrap reads the filter from the fd the loader opened"
    assert "--unshare-user" in pre and "--disable-userns" in pre, "own user namespace, nesting disabled"

    monkeypatch.setattr(app, "SECCOMP_PATH", str(tmp_path / "missing.bpf"))
    monkeypatch.setattr(app, "SANDBOX_REQUIRED", True)
    with pytest.raises(RuntimeError, match="seccomp filter"):
        app._sandbox_prefix(str(tmp_path))
    monkeypatch.setattr(app, "SANDBOX_REQUIRED", False)
    assert "--seccomp" not in app._sandbox_prefix(str(tmp_path)), "a dev box without the build runs unfiltered"


def test_code_in_the_sandbox_gets_eperm_from_namespaces_and_io_uring(monkeypatch, tmp_path):
    """against the real filter and a real bwrap: what the filter exists to stop fails with EPERM
    inside, and ordinary Python still runs."""
    if not shutil.which("bwrap"):
        pytest.skip("bwrap not installed")
    bpf = _built_seccomp(tmp_path)
    if bpf is None:
        pytest.skip("gcc or libseccomp headers missing")
    monkeypatch.setattr(app, "SANDBOX", "bwrap")
    monkeypatch.setattr(app, "SECCOMP_PATH", str(bpf))
    # NPROC counts every process of this uid, so on a developer's desktop the 512 budget is already spent
    # and bwrap's first clone gets EAGAIN; the rationing has its own test above.
    monkeypatch.setattr(app, "RLIMIT_ENABLED", False)
    work = tmp_path / "work"
    work.mkdir()
    probe = ("import ctypes, os, socket\n"
             "libc = ctypes.CDLL(None, use_errno=True)\n"
             "r = libc.syscall(425, 8, ctypes.create_string_buffer(120))\n"   # io_uring_setup on x86-64
             "print('io_uring', r, ctypes.get_errno())\n"
             "print('unshare', libc.unshare(0x10000000), ctypes.get_errno())\n"  # CLONE_NEWUSER
             "try:\n    socket.socket(40, socket.SOCK_STREAM)\nexcept OSError as e:\n    print('vsock', e.errno)\n"
             "print('sum', sum(range(10)))\n")
    # The system interpreter: a venv under $HOME is hidden by the sandbox's tmpfs over /home.
    r = subprocess.run([*app._sandbox_prefix(str(work)), "--unshare-net", "/usr/bin/python3", "-c", probe],
                       capture_output=True, text=True, timeout=60, check=False)
    if "setting up uid map" in r.stderr or "No permissions to create new namespace" in r.stderr:
        pytest.skip(f"this host refuses unprivileged user namespaces: {r.stderr.strip()[:200]}")
    assert r.returncode == 0, r.stderr
    lines = dict(line.split(" ", 1) for line in r.stdout.strip().splitlines())
    assert lines["io_uring"] == f"-1 {errno.EPERM}", r.stdout
    assert lines["unshare"] == f"-1 {errno.EPERM}", r.stdout
    assert lines["vsock"] == str(errno.EAFNOSUPPORT), r.stdout
    assert lines["sum"] == "45", "ordinary code still runs under the filter"


def test_sandbox_prefix_hides_store():
    """ISO _sandbox_prefix(bwrap) hides the durable store + sensitive dirs; scratch-only writable."""
    import shutil
    _saved_sb, _saved_db = app.SANDBOX, app.DB_PATH
    app.SANDBOX = "bwrap"
    if shutil.which("bwrap"):
        store_parent = tempfile.mkdtemp(prefix="store-")   # a REAL dir to stand in for /data
        app.DB_PATH = str(Path(store_parent, "tasks.db"))
        pre = app._sandbox_prefix("/tmp/scratch-x")
        hidden = {pre[i + 1] for i in range(len(pre) - 1) if pre[i] == "--tmpfs"}
        assert store_parent in hidden, "store's real dir hidden (cross-tenant guard)"
        assert "/home" in hidden, "/home hidden"
        assert "/srv" in hidden, "/srv hidden (app source)"
        assert all(os.path.isdir(d) for d in hidden), "only-existing dirs hidden (no bwrap mkdir-on-RO-root crash)"
        assert pre.count("--bind") == 1 and "/tmp/scratch-x" in pre, "scratch is the only --bind (writable)"
        shutil.rmtree(store_parent, ignore_errors=True)
    app.SANDBOX, app.DB_PATH = _saved_sb, _saved_db


def test_stale_scratch_is_swept_but_a_live_run_is_never_eligible(tmp_path, monkeypatch):
    """A process killed before it cleans up leaves its workdir behind, and on a dev box whose /tmp is tmpfs each
    one holds RAM. The age gate is the assertion that matters: a sweep at boot must not delete a workdir something
    touched a moment ago. Tested by mtime."""
    monkeypatch.setattr(app, "SCRATCH_ROOT", str(tmp_path))
    monkeypatch.setattr(app, "SCRATCH_STALE_SECS", 7200.0)
    now = time.time()

    stale = tmp_path / "agent-run-oldkill"
    stale.mkdir()
    (stale / "out.txt").write_text("x" * 4096)
    os.utime(stale, (now - 99_999, now - 99_999))

    fresh = tmp_path / "agent-run-livetask"
    fresh.mkdir()
    (fresh / "out.txt").write_text("still writing")

    # OLD on purpose. A freshly-made one is protected by the age gate whichever way the prefix scope goes,
    # so it cannot tell the two guards apart — the first version of this test could not, and a mutation
    # that swept the whole root passed it.
    unrelated = tmp_path / "someone-elses-dir"
    unrelated.mkdir()
    (unrelated / "theirs.txt").write_text("y" * 4096)
    os.utime(unrelated, (now - 99_999, now - 99_999))

    loose = tmp_path / "agent-run-notadir"
    loose.write_text("a file, not a scratch dir")
    os.utime(loose, (now - 99_999, now - 99_999))

    dirs = app._sweep_stale_scratch(now=now)

    assert not stale.exists(), "an abandoned scratch dir is what this is for"
    assert fresh.exists(), "a run that touched its scratch a moment ago must survive the sweep"
    assert unrelated.exists(), "only our own prefix is ours to delete"
    assert loose.exists(), "a non-directory match is not a scratch dir"
    assert dirs == 1, "the count is what gets logged, so it has to be real"

    # idempotent, and silent when there is nothing to do — it runs on every boot
    assert app._sweep_stale_scratch(now=now) == 0


def test_a_token_we_cannot_attribute_is_refused_not_pooled(monkeypatch):
    """require_user must not fall back to the literal "unknown", which is not a missing identity — it is a
    SHARED one: two tokens for different holders, neither carrying id or sub, would both resolve to
    "unknown", read each other's tasks and draw on one rate-limit bucket. A request we cannot attribute is one we cannot isolate."""
    import jwt
    monkeypatch.setattr(app, "AUTH_DISABLED", False)
    monkeypatch.setattr(app, "WEBUI_SECRET_KEY", "k" * 32)
    monkeypatch.setattr(app, "AUTH_REQUIRE_EXP", False)

    def tok(claims):
        return "Bearer " + jwt.encode(claims, "k" * 32, algorithm="HS256")

    with pytest.raises(HTTPException) as ei:
        app.require_user(tok({"email": "alice@example.com"}))
    assert ei.value.status_code == 401 and "id/sub" in str(ei.value.detail)

    assert app.require_user(tok({"sub": "alice"})) == "alice"
    assert app.require_user(tok({"id": "u-42", "sub": "alice"})) == "u-42", "id wins when both are present"

    # exp is not required by default, and that is a stated incomplete fix: the issuer is chat's OpenWebUI
    # and requiring a claim the real issuer omits would lock out every user of the product.
    assert app.require_user(tok({"sub": "alice"})) == "alice", "no exp still passes while the knob is off"
    monkeypatch.setattr(app, "AUTH_REQUIRE_EXP", True)
    with pytest.raises(HTTPException) as ei:
        app.require_user(tok({"sub": "alice"}))
    assert ei.value.status_code == 401, "with the knob on, a token that never expires is refused"
    assert app.require_user(tok({"sub": "alice", "exp": int(time.time()) + 3600})) == "alice"


def test_session_workdir_store_crud():
    """touch creates on first call; on a repeat call it sets workdir to whatever is passed (an ordinary reuse
    passes back the same value, so this is a no-op there) AND bumps last_used_at — both have to move together, or
    an expired session recreated with a fresh directory would leave its row pointing at a path that no longer
    exists forever. prune_idle_sessions returns the rows it deletes (api/app.py needs the paths to rmtree them; store.py
    does no filesystem I/O itself)."""
    s = store_mod.Store(":memory:")
    assert s.get_session_workdir("alice", "s1") is None
    s.touch_session_workdir("alice", "s1", "/tmp/workdir-a")
    assert s.get_session_workdir("alice", "s1") == "/tmp/workdir-a"
    row_before = s._db.execute(
        "SELECT created_at, last_used_at FROM session_workdirs WHERE user=? AND session_id=?", ("alice", "s1")
    ).fetchone()
    time.sleep(0.01)
    s.touch_session_workdir("alice", "s1", "/tmp/workdir-a")  # ordinary reuse: same value back
    assert s.get_session_workdir("alice", "s1") == "/tmp/workdir-a"
    row_after = s._db.execute(
        "SELECT created_at, last_used_at FROM session_workdirs WHERE user=? AND session_id=?", ("alice", "s1")
    ).fetchone()
    assert row_after["created_at"] == row_before["created_at"], "created_at is set once"
    assert row_after["last_used_at"] > row_before["last_used_at"], "last_used_at moves on every touch"

    s.touch_session_workdir("alice", "s1", "/tmp/workdir-a-replaced")  # the expired-and-recreated case
    assert s.get_session_workdir("alice", "s1") == "/tmp/workdir-a-replaced", \
        "workdir DOES change on a genuine new value — an expired session's stale path must not stick"

    s.touch_session_workdir("bob", "s1", "/tmp/workdir-b")  # different user, same session_id
    assert s.get_session_workdir("bob", "s1") == "/tmp/workdir-b"
    assert s.get_session_workdir("alice", "s1") == "/tmp/workdir-a-replaced", "the two rows are independent"
    assert s.session_workdir_paths() == {"/tmp/workdir-a-replaced", "/tmp/workdir-b"}

    old_ts = time.time() - 100_000
    s._db.execute("UPDATE session_workdirs SET last_used_at=? WHERE user='alice'", (old_ts,))
    s._db.commit()
    expired = s.prune_idle_sessions(3600)
    assert expired == [("alice", "s1", "/tmp/workdir-a-replaced")], "only the aged-out row comes back, with its path"
    assert s.get_session_workdir("alice", "s1") is None, "and it's actually gone"
    assert s.get_session_workdir("bob", "s1") == "/tmp/workdir-b", "the fresh row is untouched"


def test_boot_sweep_exempts_known_session_workdirs(tmp_path, monkeypatch):
    """A routine redeploy runs _sweep_stale_scratch at boot, sharing the same agent-run-* prefix/root as
    session workdirs — without this exemption, a session idle past AGENT_SCRATCH_STALE_SECS's 2h (but
    under the 4h SESSION_IDLE_SECS) would be silently reaped by an unrelated mechanism,
    breaking the stated idle window without anyone touching either constant. Session lifecycle belongs to
    the idle reaper alone; the boot sweep should only ever see genuinely abandoned, non-session dirs."""
    monkeypatch.setattr(app, "SCRATCH_ROOT", str(tmp_path))
    monkeypatch.setattr(app, "SCRATCH_STALE_SECS", 7200.0)
    app.store = store_mod.Store(":memory:")
    now = time.time()

    session_dir = tmp_path / "agent-run-sessionowned"
    session_dir.mkdir()
    os.utime(session_dir, (now - 99_999, now - 99_999))
    app.store.touch_session_workdir("alice", "conv-boot", str(session_dir))

    abandoned = tmp_path / "agent-run-abandoned"
    abandoned.mkdir()
    os.utime(abandoned, (now - 99_999, now - 99_999))

    dirs = app._sweep_stale_scratch(now=now)
    assert session_dir.exists(), "a known session workdir must survive the boot sweep"
    assert not abandoned.exists(), "a genuinely abandoned, non-session dir is still this sweep's job"
    assert dirs == 1


def test_get_session_workdir_info_returns_workdir_and_last_used_at():
    s = store_mod.Store(":memory:")
    assert s.get_session_workdir_info("alice", "s1") is None
    before = time.time()
    s.touch_session_workdir("alice", "s1", "/tmp/workdir-a")
    workdir, last_used_at = s.get_session_workdir_info("alice", "s1")
    assert workdir == "/tmp/workdir-a"
    assert before <= last_used_at <= time.time()
    assert s.get_session_workdir_info("bob", "s1") is None, "keyed on (user, session_id), not session_id alone"


def test_resolve_artifact_path_rejects_traversal_and_absolute(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    (work / "report.md").write_text("hi")
    outside = tmp_path / "outside.txt"
    outside.write_text("secret")

    assert app._resolve_artifact_path(str(work), "../outside.txt") is None
    assert app._resolve_artifact_path(str(work), "../../etc/passwd") is None
    assert app._resolve_artifact_path(str(work), str(outside)) is None, "absolute path rejected"
    assert app._resolve_artifact_path(str(work), "") is None


def test_resolve_artifact_path_rejects_embedded_nul_without_raising(tmp_path):
    """os.path.join/realpath raise ValueError on an embedded NUL, and filename is straight off the URL
    (%00 decodes to a real NUL byte) — this must resolve to None, not propagate an unhandled exception
    that would surface as a 500 instead of a clean 404."""
    work = tmp_path / "work"
    work.mkdir()
    assert app._resolve_artifact_path(str(work), "foo\x00.txt") is None
    assert app._resolve_artifact_path(str(work), "\x00") is None


def test_resolve_artifact_path_rejects_symlink_escape(tmp_path):
    """An intermediate symlinked directory, not just the final component — realpath dereferences the
    whole chain before the containment check runs."""
    work = tmp_path / "work"
    work.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("nope")
    (work / "link-out").symlink_to(outside)

    assert app._resolve_artifact_path(str(work), "link-out/secret.txt") is None


def test_resolve_artifact_path_supports_nested_files_and_rejects_non_regular(tmp_path):
    work = tmp_path / "work"
    (work / "reports").mkdir(parents=True)
    (work / "reports" / "out.csv").write_text("a,b\n1,2\n")
    os.mkfifo(str(work / "a-fifo"))

    path, dev, ino = app._resolve_artifact_path(str(work), "reports/out.csv")
    target = (work / "reports" / "out.csv").resolve()
    assert path == str(target)
    st = target.stat()
    assert (dev, ino) == (st.st_dev, st.st_ino)
    assert app._resolve_artifact_path(str(work), "a-fifo") is None, "non-regular files are never served"
    assert app._resolve_artifact_path(str(work), "reports") is None, "a directory is not a file"
    assert app._resolve_artifact_path(str(work), "nope.txt") is None


def test_resolve_artifact_path_is_not_limited_by_artifact_max_files(tmp_path, monkeypatch):
    """The inline-preview cap (ARTIFACT_MAX_FILES) must not gate what's fetchable — a file made after the
    cap still exists on disk, and the route exists to let it be downloaded."""
    monkeypatch.setattr(app, "ARTIFACT_MAX_FILES", 1)
    work = tmp_path / "work"
    work.mkdir()
    for i in range(5):
        (work / f"f{i}.txt").write_text(str(i))
    assert app._resolve_artifact_path(str(work), "f4.txt") is not None


def test_open_artifact_for_streaming_whole_file_or_nothing(tmp_path):
    p = tmp_path / "f.bin"
    p.write_bytes(b"\x00\x01hello")           # binary is fine here — unlike _read_artifact, no utf-8 decode
    dev, ino = _stat_identity(p)

    fh, size, oversize = app._open_artifact_for_streaming(str(p), 1024, dev, ino)
    assert (fh.read(), size, oversize) == (b"\x00\x01hello", 7, False)
    fh.close()

    fh, size, oversize = app._open_artifact_for_streaming(str(p), 7, dev, ino)   # exactly at the cap
    assert (fh.read(), size, oversize) == (b"\x00\x01hello", 7, False)
    fh.close()

    assert app._open_artifact_for_streaming(str(p), 3, dev, ino) == (None, 0, True), \
        "over cap -> (None, 0, True), never a partial handle"
    assert app._open_artifact_for_streaming(str(tmp_path / "missing"), 1024, dev, ino) == (None, 0, False)


def test_open_artifact_for_streaming_over_cap_vs_unreadable_are_distinguishable(tmp_path):
    """The endpoint needs to tell these apart (413 vs 404) — conflating them was the bug: a file the
    session reaper deletes between _resolve_artifact_path and this call must not report 413."""
    unreadable = tmp_path / "gone-by-the-time-we-read-it"
    fh, size, oversize = app._open_artifact_for_streaming(str(unreadable), 1024, 0, 0)
    assert (fh, size, oversize) == (None, 0, False)


def test_open_artifact_for_streaming_does_not_hang_on_a_fifo(tmp_path):
    """The TOCTOU this endpoint is exposed to that _read_artifact never was: a DIFFERENT, concurrently
    running turn on the same session_id can swap a regular file for a FIFO between
    _resolve_artifact_path's lstat check and this open(). Without O_NONBLOCK, opening a FIFO for read with
    no writer connected blocks forever — this test proves it returns promptly instead."""
    p = tmp_path / "swapped-to-fifo"
    os.mkfifo(str(p))
    dev, ino = _stat_identity(p)
    fh, size, oversize = app._open_artifact_for_streaming(str(p), 1024, dev, ino)   # must not hang
    assert (fh, size, oversize) == (None, 0, False)


def test_open_artifact_for_streaming_rejects_a_file_swapped_after_the_check(tmp_path):
    """The intermediate-symlink race: _resolve_artifact_path approves a file, then something (a
    concurrently-running turn on the same session, via ordinary sandboxed file operations) swaps it for
    different content at the SAME path before this function's open() runs. O_NOFOLLOW doesn't catch this —
    it only guards the final path component, and the swap here IS the final component, done via
    rename-over rather than a symlink, which is indistinguishable to O_NOFOLLOW from an ordinary write.
    The dev/ino check is what actually closes it: a different inode at open time is refused outright."""
    original = tmp_path / "report.md"
    original.write_text("original content")
    approved_dev, approved_ino = _stat_identity(original)

    swapped_in = tmp_path / "attacker-content"
    swapped_in.write_text("attacker-controlled content")
    os.replace(str(swapped_in), str(original))       # same path, now a DIFFERENT inode
    assert _stat_identity(original) != (approved_dev, approved_ino), "the swap must actually change identity"

    fh, size, oversize = app._open_artifact_for_streaming(str(original), 1024, approved_dev, approved_ino)
    assert (fh, size, oversize) == (None, 0, False), "a file identity mismatch must refuse the open, not serve it"


def test_open_artifact_for_streaming_no_fd_leak_when_fstat_mismatches(tmp_path, monkeypatch):
    """Regression for the fd leak: the branch that rejects a dev/ino mismatch (or a non-regular file caught
    at fstat time) must close the fd it just opened, not just return."""
    p = tmp_path / "f.txt"
    p.write_text("x")
    closed = []
    real_close = os.close
    monkeypatch.setattr(os, "close", lambda fd: (closed.append(fd), real_close(fd)))
    app._open_artifact_for_streaming(str(p), 1024, 0, 0)   # wrong dev/ino on purpose -> the mismatch branch
    assert closed, "the opened fd must be explicitly closed on the mismatch path"


def test_stream_artifact_chunks_closes_the_handle_and_respects_chunk_size(tmp_path, monkeypatch):
    monkeypatch.setattr(app, "_ARTIFACT_STREAM_CHUNK_BYTES", 4)
    p = tmp_path / "f.txt"
    p.write_text("0123456789")
    fh = open(str(p), "rb")
    chunks = list(app._stream_artifact_chunks(fh))
    assert chunks == [b"0123", b"4567", b"89"], "reads in bounded chunks, not the whole file at once"
    assert fh.closed, "the generator must close its file handle once exhausted"


def test_stream_artifact_chunks_closes_the_handle_on_early_teardown(tmp_path):
    """Starlette closes the generator early on a client disconnect mid-download — a generator's `finally`
    still runs when torn down via GeneratorExit, which is what actually reclaims the fd in that case."""
    p = tmp_path / "f.txt"
    p.write_text("0123456789")
    fh = open(str(p), "rb")
    gen = app._stream_artifact_chunks(fh)
    next(gen)              # pull one chunk, then abandon it — simulates a disconnect mid-stream
    gen.close()
    assert fh.closed


def test_content_disposition_neutralizes_header_injection_and_quotes():
    header = app._content_disposition('evil"; x=1\r\nX-Injected: yes')
    assert "\r" not in header and "\n" not in header
    assert '"; x=1' not in header.split("filename*=")[0], "quote/CRLF chars stripped from the ASCII fallback"
    header_unicode = app._content_disposition("café report.md")
    assert "filename*=UTF-8''caf%C3%A9%20report.md" in header_unicode


def test_get_artifact_endpoint_404_no_such_session(tmp_path):
    app.store = store_mod.Store(":memory:")
    with pytest.raises(HTTPException) as ei:
        app.get_artifact("no-such-session", "report.md", "alice")
    assert ei.value.status_code == 404


def test_get_artifact_endpoint_respects_artifact_max_files_off_switch(tmp_path, monkeypatch):
    """AGENT_ARTIFACT_MAX_FILES's own inline comment calls 0 "feature off". _collect_artifacts honors that
    for the inline preview; this route must too, or an operator relying on that env var for a compliance
    reason believes artifact access is disabled while every session's files stay fully downloadable."""
    monkeypatch.setattr(app, "ARTIFACT_MAX_FILES", 0)
    app.store = store_mod.Store(":memory:")
    work = tmp_path / "work"
    work.mkdir()
    (work / "report.md").write_text("hi")
    app.store.touch_session_workdir("alice", "conv-off", str(work))
    with pytest.raises(HTTPException) as ei:
        app.get_artifact("conv-off", "report.md", "alice")
    assert ei.value.status_code == 404


def test_get_artifact_endpoint_tenant_isolation_is_the_missing_row(tmp_path):
    """A session_id guessed/leaked under a different account has no matching row at all — unlike
    GET /run/{id}'s 403-vs-404 split, this can't be used to distinguish "wrong owner" from "never
    existed"."""
    app.store = store_mod.Store(":memory:")
    work = tmp_path / "alice-work"
    work.mkdir()
    (work / "report.md").write_text("alice's file")
    app.store.touch_session_workdir("alice", "conv-1", str(work))

    with pytest.raises(HTTPException) as ei:
        app.get_artifact("conv-1", "report.md", "mallory")
    assert ei.value.status_code == 404


def test_get_artifact_endpoint_404_when_workdir_gone(tmp_path):
    app.store = store_mod.Store(":memory:")
    app.store.touch_session_workdir("alice", "conv-2", str(tmp_path / "long-gone"))
    with pytest.raises(HTTPException) as ei:
        app.get_artifact("conv-2", "report.md", "alice")
    assert ei.value.status_code == 404


def test_get_artifact_endpoint_404_no_such_artifact(tmp_path):
    app.store = store_mod.Store(":memory:")
    work = tmp_path / "work"
    work.mkdir()
    app.store.touch_session_workdir("alice", "conv-3", str(work))
    with pytest.raises(HTTPException) as ei:
        app.get_artifact("conv-3", "../../etc/passwd", "alice")
    assert ei.value.status_code == 404


def test_get_artifact_endpoint_413_over_download_cap(tmp_path, monkeypatch):
    monkeypatch.setattr(app, "ARTIFACT_DOWNLOAD_MAX_BYTES", 4)
    app.store = store_mod.Store(":memory:")
    work = tmp_path / "work"
    work.mkdir()
    (work / "big.txt").write_text("way too much text for the cap")
    app.store.touch_session_workdir("alice", "conv-4", str(work))
    with pytest.raises(HTTPException) as ei:
        app.get_artifact("conv-4", "big.txt", "alice")
    assert ei.value.status_code == 413
    assert "AGENT_ARTIFACT_DOWNLOAD_MAX_BYTES" in ei.value.detail


def test_get_artifact_endpoint_404_not_413_when_read_fails_for_a_reason_other_than_size(tmp_path, monkeypatch):
    """A file that passes _resolve_artifact_path's check but is gone/unreadable by the time
    _open_artifact_for_streaming actually opens it (the idle reaper's rmtree racing a request, most realistically)
    must 404, not 413 — 413 is specifically "too big", and reporting it for an unrelated failure is a
    misleading error for whoever's debugging the download that just failed."""
    app.store = store_mod.Store(":memory:")
    work = tmp_path / "work"
    work.mkdir()
    (work / "report.md").write_text("hi")
    app.store.touch_session_workdir("alice", "conv-race", str(work))
    monkeypatch.setattr(app, "_open_artifact_for_streaming", lambda path, cap, dev, ino: (None, 0, False))
    with pytest.raises(HTTPException) as ei:
        app.get_artifact("conv-race", "report.md", "alice")
    assert ei.value.status_code == 404


def test_get_artifact_endpoint_200_serves_a_streaming_response_with_headers(tmp_path):
    """Content bytes are verified end-to-end over real HTTP below
    (test_get_artifact_endpoint_over_real_http_with_nested_filename) — StreamingResponse wraps a sync
    generator in iterate_in_threadpool, an async iterator, which needs a running event loop to drain and
    TestClient already does that correctly. This checks what's observable without consuming the body:
    response type, headers, and that the underlying file is real content of the right size."""
    app.store = store_mod.Store(":memory:")
    work = tmp_path / "work"
    (work / "reports").mkdir(parents=True)
    (work / "reports" / "out.csv").write_text("a,b\n1,2\n")
    app.store.touch_session_workdir("alice", "conv-5", str(work))
    _workdir, last_used_at = app.store.get_session_workdir_info("alice", "conv-5")

    resp = app.get_artifact("conv-5", "reports/out.csv", "alice")
    assert isinstance(resp, app.StreamingResponse)
    assert resp.media_type == "application/octet-stream"
    assert resp.headers["content-length"] == str(len(b"a,b\n1,2\n"))
    assert 'filename="out.csv"' in resp.headers["content-disposition"]
    expected_expiry = int(last_used_at + app.SESSION_IDLE_SECS)
    assert resp.headers["x-artifact-session-expires-at"] == str(expected_expiry)


def test_get_artifact_endpoint_over_real_http_with_nested_filename(tmp_path):
    """Direct-call tests above exercise get_artifact() as a plain function; that never proves FastAPI's
    `{filename:path}` route converter actually captures a slash instead of splitting the URL into two path
    segments. Through the real ASGI app is the only way to catch that."""
    from starlette.testclient import TestClient
    _s = (app.AUTH_DISABLED, app.store)
    app.AUTH_DISABLED, app.store = True, store_mod.Store(":memory:")
    work = tmp_path / "work"
    (work / "reports").mkdir(parents=True)
    (work / "reports" / "out.csv").write_text("a,b\n1,2\n")
    app.store.touch_session_workdir("dev-bypass-user", "conv-http", str(work))
    _tc = TestClient(app.app)
    try:
        r = _tc.get("/sessions/conv-http/artifacts/reports/out.csv")
        assert r.status_code == 200, r.text
        assert r.content == b"a,b\n1,2\n"
        assert r.headers["content-length"] == str(len(b"a,b\n1,2\n")), \
            "StreamingResponse doesn't know its own length — this has to come from Content-Length being set explicitly"
        assert 'filename="out.csv"' in r.headers["content-disposition"]
        assert _tc.get("/sessions/conv-http/artifacts/reports/nope.csv").status_code == 404

        r_nul = _tc.get("/sessions/conv-http/artifacts/foo%00.txt")
        assert r_nul.status_code == 404, \
            f"a %00 in the URL must decode to a real NUL and 404 cleanly, not crash the handler: {r_nul.text}"
    finally:
        app.AUTH_DISABLED, app.store = _s


def test_the_sandbox_hides_fly_machine_api_dir_behind_a_tmpfs_whenever_it_exists(monkeypatch):
    """Fly mounts its machine API as a unix socket under /.fly, and the sandbox's read-only bind
    of / does not stop connect() on a socket. Hiding /.fly behind a tmpfs takes the socket out of the
    code's view whether or not it would accept the code's uid."""
    if not shutil.which("bwrap"):
        pytest.skip("bwrap not installed")
    monkeypatch.setattr(app, "SANDBOX", "bwrap")
    real_isdir = os.path.isdir
    monkeypatch.setattr(app.os.path, "isdir", lambda p: p == "/.fly" or real_isdir(p))
    pre = app._sandbox_prefix("/tmp/scratch-fly")
    hidden = {pre[i + 1] for i in range(len(pre) - 1) if pre[i] == "--tmpfs"}
    assert "/.fly" in hidden, "/.fly must be hidden behind a tmpfs, not left visible under the read-only root"


def test_watchdog_exits_on_the_third_miss_in_a_row_and_not_after_two(monkeypatch):
    """A hung server never exits on its own, and an exit is the only thing Fly's on-failure
    policy restarts. Two misses followed by an answer reset the count; three in a row exit with 1."""
    monkeypatch.setattr(app, "WATCHDOG_SECS", 0.001)
    answers = [False, False, True, False, False, False, True]
    probes: list[bool] = []
    exits: list[int] = []

    def probe() -> bool:
        probes.append(answers[len(probes)])
        return probes[-1]

    app._watchdog_loop(probe=probe, exit_=exits.append, stop=threading.Event())
    assert exits == [1]
    assert len(probes) == 6, "the loop must exit on the sixth probe, the third miss in a row"


def test_watchdog_is_on_only_on_fly_unless_turned_off():
    """Off Fly nothing restarts the process, so an exit would just stop it."""
    import subprocess
    import sys

    def watchdog(env: dict[str, str]) -> str:
        e = {k: v for k, v in os.environ.items() if k not in ("AGENT_WATCHDOG_SECS", "FLY_MACHINE_ID")}
        e.update(env, AGENT_DB_PATH=":memory:")
        return subprocess.run([sys.executable, "-c", "import app; print(app.WATCHDOG_SECS)"], env=e,
                              cwd=Path(app.__file__).parent, capture_output=True, text=True, check=True).stdout.strip()

    assert watchdog({}) == "0"
    assert watchdog({"FLY_MACHINE_ID": "m1"}) == "20"
    assert watchdog({"FLY_MACHINE_ID": "m1", "AGENT_WATCHDOG_SECS": "0"}) == "0"


def test_metrics_refuses_a_near_miss_or_missing_bearer_and_accepts_the_exact_token(monkeypatch):
    """/metrics compares the bearer in constant time; a same-length wrong token and a missing header are 401."""
    from starlette.testclient import TestClient
    monkeypatch.setattr(app, "METRICS_TOKEN", "unit-metrics-token")
    tc = TestClient(app.app)
    assert tc.get("/metrics", headers={"authorization": "Bearer unit-metrics-tokeX"}).status_code == 401
    assert tc.get("/metrics", headers={"authorization": "Bearer unit-metrics-token "}).status_code == 401
    assert tc.get("/metrics").status_code == 401
    assert tc.get("/metrics", headers={"authorization": "Bearer unit-metrics-token"}).status_code == 200


# --------------------------------------------------------------------------- the store's old task rows


def _row(s, task_id, user, updated_at=None):
    """A task row as an earlier version of this service wrote it; nothing writes them any more."""
    now = time.time() if updated_at is None else updated_at
    s._tasks.run('INSERT INTO tasks (id,"user",state,created_at,updated_at) VALUES (?,?,?,?,?)',
                 (task_id, user, "COMPLETED", now, now))


def _rows_of(s, user):
    return s._tasks.run('SELECT COUNT(*) AS c FROM tasks WHERE "user"=?', (user,), fetch="one")["c"]


def test_migrate_caller_moves_an_anonymous_sessions_rows_onto_the_account():
    """Signing in re-keys the anonymous session's rows onto the account, beside the account's own, so deleting the
    account later reaches them too."""
    s = store_mod.Store(":memory:")
    _row(s, "own", "chat/user-42")
    _row(s, "m1", "chat/anon-1")
    _row(s, "m2", "chat/anon-1")
    assert s.migrate_caller("chat", "anon-1", "user-42") == {"migrated": 2}
    assert _rows_of(s, "chat/anon-1") == 0
    assert _rows_of(s, "chat/user-42") == 3, "the account's own row is untouched, the anonymous rows join it"


def test_migrate_caller_is_idempotent_and_scoped_to_its_own_caller():
    s = store_mod.Store(":memory:")
    _row(s, "i1", "chat/anon-1")
    _row(s, "o1", "other-chat/anon-1")
    assert s.migrate_caller("chat", "anon-1", "user-42") == {"migrated": 1}
    assert s.migrate_caller("chat", "anon-1", "user-42") == {"migrated": 0}, "a retried sign-in moves nothing"
    assert _rows_of(s, "other-chat/anon-1") == 1, "a same-named subject under another caller is untouched"


def test_migrate_caller_no_op_on_missing_or_identical_subjects():
    s = store_mod.Store(":memory:")
    _row(s, "n1", "chat/anon-1")
    assert s.migrate_caller("chat", "", "user-42") == {"migrated": 0}
    assert s.migrate_caller("chat", "anon-1", "") == {"migrated": 0}
    assert s.migrate_caller("chat", "anon-1", "anon-1") == {"migrated": 0}
    assert _rows_of(s, "chat/anon-1") == 1


def test_migrate_caller_endpoint_scopes_to_the_authenticated_caller_and_sanitises_subjects(monkeypatch):
    """The endpoint uses its own authenticated caller, never a value the body names, and strips a subject the way
    `_principal` does, so a stray `/` cannot reach another caller's namespace."""
    monkeypatch.setattr(app, "store", store_mod.Store(":memory:"))
    _row(app.store, "cm1", "chat/anon-1")
    _row(app.store, "cm2", "other-caller/anon-1")
    _row(app.store, "cs1", "chat/anon1evil")
    resp = app.migrate_caller(app.MigrateCallerRequest(old_subject="anon-1", new_subject="user-42"), "chat/someone")
    assert resp.migrated == 1
    assert _rows_of(app.store, "other-caller/anon-1") == 1
    resp = app.migrate_caller(app.MigrateCallerRequest(old_subject="anon1/evil", new_subject="user-42"), "chat")
    assert resp.migrated == 1, "the stray '/' is stripped, matching the sanitised form the row was written under"


def test_delete_caller_deletes_the_accounts_rows_and_says_how_many(monkeypatch, tmp_path):
    """Chat reads `tasks_deleted` from /callers/delete; the rows are the account's, and nobody else's go."""
    monkeypatch.setattr(app, "store", store_mod.Store(":memory:"))
    _row(app.store, "d1", "chat/alice")
    _row(app.store, "d2", "chat/alice")
    _row(app.store, "d3", "chat/bob")
    wd = tmp_path / "w"
    wd.mkdir()
    app.store.touch_session_workdir("chat/alice", "conv-1", str(wd))
    r = app.delete_caller(app.DeleteCallerRequest(subject="alice"), "chat")
    assert (r.tasks_deleted, r.workdirs_deleted) == (2, 1)
    assert not wd.exists()
    assert _rows_of(app.store, "chat/bob") == 1


def test_prune_removes_old_rows_whatever_state_a_crash_left_them_in():
    """Nothing runs tasks any more, so a row left WORKING by a crash is as old as any other and goes by age."""
    s = store_mod.Store(":memory:")
    _row(s, "old", "u", updated_at=0.0)
    s._tasks.run("UPDATE tasks SET state='WORKING' WHERE id='old'")
    s._tasks.run("INSERT INTO task_events (task_id,seq,type,data) VALUES ('old',1,'state','{}')")
    _row(s, "new", "u")
    assert s.prune(3600) == 1
    assert s.count() == 1
    assert s._tasks.run("SELECT COUNT(*) AS c FROM task_events", fetch="one")["c"] == 0, "its events go with it"


def test_prune_corpus_removes_rows_past_their_own_retention():
    s = store_mod.Store(":memory:")
    for task_id, at in (("old", 0.0), ("new", time.time())):
        s._db.execute("INSERT INTO verify_corpus (task_id,created_at,tier,kind,prompt,detail) VALUES (?,?,?,?,?,?)",
                      (task_id, at, "tier1", "k", "p", "d"))
    s._db.commit()
    assert s.prune_corpus(3600) == 1
    assert [r["task_id"] for r in s._db.execute("SELECT task_id FROM verify_corpus")] == ["new"]


def test_a_database_from_before_the_later_columns_opens_and_keeps_its_rows(tmp_path):
    """`CREATE TABLE IF NOT EXISTS` is a no-op against an existing table, so a column added later reaches an existing
    tasks.db only through the migration; opening such a file must work, twice."""
    db = str(tmp_path / "old.db")
    old = sqlite3.connect(db)
    old.executescript("CREATE TABLE tasks (id TEXT PRIMARY KEY, user TEXT NOT NULL, state TEXT NOT NULL, "
                      "result TEXT, result_truncated INTEGER NOT NULL DEFAULT 0, error TEXT, summary TEXT, "
                      "verified INTEGER NOT NULL DEFAULT 0, model_calls INTEGER NOT NULL DEFAULT 0, "
                      "tokens INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL, updated_at REAL NOT NULL)")
    old.execute("INSERT INTO tasks (id,user,state,created_at,updated_at) VALUES ('pre','chat/u','COMPLETED',1,1)")
    old.commit()
    old.close()
    s = store_mod.Store(db)
    assert s.count() == 1
    assert s.migrate_caller("chat", "u", "v") == {"migrated": 1}, "the migrated table is writable"
    store_mod.Store(db).close()                              # idempotent: a second open must not re-ALTER
    s.close()


# --------------------------------------------------------------------------- health, metrics, environment


def test_healthz_reports_the_build_and_names_no_secret(monkeypatch):
    """The deploy workflow reads `build` from /healthz; the route is unauthenticated, so nothing secret is in it."""
    monkeypatch.setattr(app, "BUILD_SHA", "abc123")
    monkeypatch.setattr(app, "WEBUI_SECRET_KEY", "s3cret-value-for-the-test")
    h = app.healthz()
    assert h["build"] == "abc123" and h["api"] == app.API_VERSION and h["status"] == "ok"
    assert "s3cret-value-for-the-test" not in json.dumps(h)


def test_metrics_count_the_sandbox_calls_the_mcp_server_logs(monkeypatch):
    monkeypatch.setattr(app, "METRICS_TOKEN", "")
    before = dict(app._METRICS)
    app._sandbox_log_event("sandbox_mcp.call", tool="run_code", principal="p", outcome="exit", code=0, ms=1)
    app._sandbox_log_event("sandbox_mcp.call", tool="run_code", principal="p", outcome="timeout", ms=7000)
    assert app._METRICS["sandbox_calls_total"] == before["sandbox_calls_total"] + 2
    assert app._METRICS["sandbox_call_timeouts_total"] == before["sandbox_call_timeouts_total"] + 1
    body = app.metrics(None).body.decode()
    assert "# TYPE sandbox_calls_total counter" in body


def test_every_backend_runs_a_sandbox_command_with_only_the_fixed_environment(tmp_path, monkeypatch):
    """The code's environment is `sandbox_env`'s fixed names and nothing of this process's: no secret of the
    service can reach it by a name nobody thought to filter. Checked on the bwrap backend by running `env`."""
    import sandbox_backend
    monkeypatch.setenv("SANDBOX_TEST_SECRET_TOKEN", "must-not-leak")
    # A stand-in prefix that drops the `--unshare-net` the backend appends and runs the command as given.
    prefix = ["sh", "-c", 'shift; exec "$@"', "_"]
    b = sandbox_backend.BwrapBackend(sandbox_prefix=lambda work: prefix, workdir_for=lambda p, c: str(tmp_path))
    h = b.connect("p", "c", sandbox_backend.Tier.RUN_CODE)
    res = b.exec(h, ["env"], 10)
    got = dict(line.split("=", 1) for line in res.stdout.splitlines() if "=" in line)
    got.pop("PWD", None)  # the stand-in shell sets it; it names the workdir, not anything of the service's
    assert got == sandbox_backend.sandbox_env(str(tmp_path)), res.stdout
    assert set(sandbox_backend.sandbox_env("/h")) == {*sandbox_backend._ENV_BASE, "HOME", "TMPDIR"}



class _WorkspaceBackend:
    """A remote backend (E2B, Docker) holding one conversation's sandbox, which keeps no workdir row."""
    name = "e2b"

    def __init__(self, owner, conversation, files):
        self.owner, self.conversation, self.files = owner, conversation, files

    def find(self, principal, conversation, tier):
        from sandbox_backend import Handle
        if (principal, conversation) != (self.owner, self.conversation):
            return None
        return Handle(key=f"{principal}/{conversation}", tier=tier)

    def read(self, h, rel, limit):
        from sandbox_backend import SandboxError
        if rel not in self.files:
            raise SandboxError("not a file")
        return self.files[rel][:limit]


def test_get_artifact_on_a_remote_backend_serves_a_file_the_sandbox_tools_wrote(monkeypatch):
    """The sandbox MCP tools never write a workdir row on a remote backend, so a file they wrote is found
    through the backend, under the same (principal, conversation), and no one else's key reaches it."""
    png = b"\x89PNG\r\n\x1a\n" + bytes(range(256))
    monkeypatch.setattr(app, "SANDBOX_BACKEND", _WorkspaceBackend("alice", "conv-mcp", {"out/chart.png": png}))
    app.store = store_mod.Store(":memory:")

    r = app.get_artifact("conv-mcp", "out/chart.png", "alice")
    assert r.status_code == 200 and r.body == png
    assert "chart.png" in r.headers["content-disposition"]

    with pytest.raises(HTTPException) as ei:
        app.get_artifact("conv-mcp", "out/chart.png", "mallory")
    assert ei.value.status_code == 404
