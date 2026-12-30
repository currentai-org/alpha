"""The per-conversation sandbox as an MCP server.

Chat already runs its own tool loop and already has web search. What it lacks is a place to run code. This module
serves a sandbox of the conversation's own as six MCP tools, so chat's model can search and then compute in one turn:

- The sandbox has no network at all. The code looks nothing up; chat's web search does that before it runs.
- The code's environment is a fixed set of names built from nothing (`sandbox_env`), so no secret of this service
  can reach it.

A seventh tool, `put_file`, is chat's own: it places the person's attachments, as bytes, before the code runs, and
chat never offers it to the model (web mcp/sandboxAttachments.ts).

The tools reach the code and its files only through a `SandboxBackend` (`sandbox_backend.py`): E2B hosted, Docker
for self-host, bubblewrap for local stacks and the tests. With `BwrapBackend` the workspace is the conversation's
session workdir, so the artifact route serves anything the code writes.

Auth is the service's own: `Authorization: Bearer <token>` checked by `require_user`, `X-Agent-Subject`
for the visitor inside the caller. `X-Agent-Session` names the conversation; without it a call is refused,
since an unkeyed workspace would be a fresh one per call and nothing would carry between calls.
`X-Agent-Sandbox-Timeout` is the seconds a command may run, capped by `RUN_TIMEOUT_MAX_SECS`.
"""

from __future__ import annotations

import base64
import binascii
import csv
import io
import json
import os
import subprocess
import sys
import threading
from collections.abc import Callable
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Literal

import openpyxl
import sandbox_backend
from anyio import from_thread, to_thread
from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import ToolAnnotations
from openpyxl.styles import Font
from openpyxl.utils import get_column_letter
from pydantic import BaseModel
from sandbox_backend import (  # noqa: F401  (sandbox_env re-exported)
    Handle,
    OnWait,
    SandboxBackend,
    SandboxError,
    Tier,
    sandbox_env,
)

# How long one command may run. The caller names it per turn in `X-Agent-Sandbox-Timeout` (web sandboxServer.ts: a
# chat turn asks 7 s, a long task's turn on the worker 120 s); a call that names none gets the default, and one that
# asks more than the maximum gets the maximum, so the caller chooses within a bound only the operator sets.
RUN_TIMEOUT_SECS = float(os.environ.get("AGENT_SANDBOX_MCP_TIMEOUT_SECS", "7"))
RUN_TIMEOUT_MAX_SECS = float(os.environ.get("AGENT_SANDBOX_MCP_TIMEOUT_MAX_SECS", "120"))
# Chat cuts a tool result at 8,000 characters, counted as JavaScript does (serversKit.ts, MAX_RESULT_CHARS), and its cut
# drops the end. So a run's whole reply stays within that, and only this file decides what the model misses.
REPLY_MAX_CHARS = 8000
OUTPUT_MAX_CHARS = 6000
STDERR_MAX_CHARS = 2000
AFTER_MAX_CHARS = 3000  # what follows the output: the new files and the notes about tables
READ_MAX_BYTES = 200_000
WRITE_MAX_BYTES = 2_000_000
# Formats that are not text, so a write_file call naming one stores text no spreadsheet, word processor or PDF
# reader opens. Each maps to the guest library that makes it (sandbox/deploy/e2b-template/guest-libraries.in).
BINARY_DOCUMENTS = {
    ".xlsx": "openpyxl", ".xlsm": "openpyxl", ".xls": "openpyxl (as .xlsx)",
    ".docx": "python-docx", ".doc": "python-docx (as .docx)",
    ".pptx": "python-pptx", ".ppt": "python-pptx (as .pptx)",
    ".pdf": "reportlab",
}
# What write_table saves. Money is the one column type it changes: half-up to two decimals, and in a spreadsheet a
# two-decimal number format, so float error such as 259.906 or 87.09999999999999 never reaches the person.
TABLE_FORMATS = (".xlsx", ".csv")
TABLE_MAX_CELLS = 200_000
# xlsx_read.py reads a workbook in a process with its own memory and CPU limits. Two at a time, so together they stay
# under the service's own memory limit; this many seconds is the longest one may take, waiting on a busy machine.
XLSX_READER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "xlsx_read.py")
XLSX_READ_SECS = 40
_XLSX_READS = threading.BoundedSemaphore(2)
MONEY_FORMAT = "#,##0.00"
CENT = Decimal("0.01")
# write_table keeps each table's columns and totals here, beside the table, so a later run_code or run_command that
# overwrites the same file with a header matching them is saved again through table_bytes, and the code's float error
# never reaches the person. list_files and a run's file list leave the records out, and chat hands back no file under
# a dot-directory (web mcp/sandboxFiles.ts, isHousekeeping).
SCHEMA_DIR = ".write_table"
# One file chat places for the code: a person's attachment, at most the size chat seeds (web sandboxAttachments.ts).
PUT_MAX_BYTES = int(os.environ.get("AGENT_ATTACHMENT_MAX_BYTES", str(10 * 1000 * 1000)))
# One call's request body: a put's base64 (4/3 of its bytes) and the JSON-RPC around it. The SDK's own default, 4 MiB,
# would refuse any file over about 3 MB with a bare 413.
REQUEST_MAX_BYTES = 4 * ((PUT_MAX_BYTES + 2) // 3) + 64 * 1024
SESSION_MAX_CHARS = 200


class SandboxRefused(ToolError):
    """A call the sandbox will not run, with the reason the model reads back. A ToolError, so the SDK keeps
    its text in the error result; any other exception reaches the client as a bare "Error executing tool"."""


class TableColumn(BaseModel):
    """One column of a write_table call: its header and what its cells hold."""

    name: str
    type: Literal["money", "number", "integer", "text"] = "text"


Cell = str | int | float | bool | None


def _number(value: Cell, where: str) -> Decimal:
    if isinstance(value, bool):
        raise SandboxRefused(f"{where}: {value!r} is not a number")
    try:
        d = Decimal(str(value).strip())
    except InvalidOperation:
        raise SandboxRefused(f"{where}: {value!r} is not a number; pass amounts as plain numbers") from None
    if not d.is_finite():
        raise SandboxRefused(f"{where}: {value!r} is not a finite number")
    return d


def _cell(value: Cell, column: TableColumn, where: str) -> Cell | Decimal:
    """A cell as written: money rounded half-up to the cent, an integer as an int, a number as the value given
    (a numeric string becomes a number), text as a string. An empty cell stays empty."""
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if column.type == "text":
        return str(value)
    d = _number(value, where)
    if column.type == "money":
        return d.quantize(CENT, rounding=ROUND_HALF_UP)
    if column.type == "integer":
        if d != d.to_integral_value():
            raise SandboxRefused(f"{where}: {value!r} is not a whole number")
        return int(d)
    return value if isinstance(value, int | float) else _plain(d)


def _plain(d: Decimal) -> int | float:
    return int(d) if d == d.to_integral_value() else float(d)


def table_bytes(path: str, columns: list[TableColumn], rows: list[list[Cell]], totals: list[str] | None = None) -> bytes:
    """The bytes write_table saves at `path` (.xlsx or .csv), or SandboxRefused with what to fix."""
    ext = os.path.splitext(path)[1].lower()
    if ext not in TABLE_FORMATS:
        raise SandboxRefused(f"{path}: write_table saves .xlsx or .csv; write other text with write_file and other "
                             "formats with run_code")
    if not columns:
        raise SandboxRefused("a table needs at least one column")
    if len(columns) * (len(rows) + 2) > TABLE_MAX_CELLS:
        raise SandboxRefused(f"the table is over {TABLE_MAX_CELLS} cells")
    names = [c.name for c in columns]
    summed = set(totals or [])
    unknown = summed - set(names)
    if unknown:
        raise SandboxRefused(f"totals names {sorted(unknown)}, which are not columns ({names})")
    for c in columns:
        if c.name in summed and c.type == "text":
            raise SandboxRefused(f"totals names {c.name!r}, a text column")

    body: list[list] = []
    for i, row in enumerate(rows, start=1):
        if len(row) != len(columns):
            raise SandboxRefused(f"row {i} has {len(row)} cells for {len(columns)} columns")
        body.append([_cell(v, c, f"row {i}, column {c.name!r}") for v, c in zip(row, columns, strict=True)])

    total_row: list | None = None
    if summed:
        total_row = []
        labelled = False
        for j, c in enumerate(columns):
            if c.name in summed:
                s = sum((Decimal(str(r[j])) for r in body if r[j] is not None), Decimal(0))
                total_row.append(s.quantize(CENT, rounding=ROUND_HALF_UP) if c.type == "money" else _plain(s))
            elif not labelled:
                total_row.append("Total")
                labelled = True
            else:
                total_row.append(None)

    if ext == ".csv":
        out = io.StringIO()
        w = csv.writer(out)
        w.writerow(names)
        for r in [*body, *([total_row] if total_row else [])]:
            w.writerow(["" if v is None else f"{v:.2f}" if isinstance(v, Decimal) else v for v in r])
        return out.getvalue().encode("utf-8")

    wb = openpyxl.Workbook()
    ws = wb.worksheets[0]
    ws.append(names)
    for cell in ws[1]:
        cell.font = Font(bold=True)
    ws.freeze_panes = "A2"
    for r in body:
        ws.append([float(v) if isinstance(v, Decimal) else v for v in r])
    if total_row:
        ws.append([float(v) if isinstance(v, Decimal) else v for v in total_row])
        for cell in ws[ws.max_row]:
            cell.font = Font(bold=True)
    for j, c in enumerate(columns, start=1):
        letter = get_column_letter(j)
        if c.type == "money":
            for (cell,) in ws.iter_rows(min_row=2, min_col=j, max_col=j):
                cell.number_format = MONEY_FORMAT
        width = max([len(c.name), *(len(f"{v:,.2f}" if isinstance(v, Decimal) else str(v)) for r in body
                                    if (v := r[j - 1]) is not None)])
        ws.column_dimensions[letter].width = min(width + 2, 60)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def schema_path(path: str) -> str:
    """Where write_table keeps the columns of the table at `path`."""
    return f"{SCHEMA_DIR}/{os.path.normpath(path).lstrip('/')}.json"


class NotPlainTable(SandboxRefused):
    """A workbook holding more than one table's cells (formulas, other sheets, charts or pictures), which saving it
    through table_bytes would lose."""


def _read_xlsx(path: str, data: bytes) -> list[list]:
    """The first worksheet's rows that hold anything, read by xlsx_read.py."""
    # openpyxl imports numpy, whose OpenBLAS kills a process it can't start a thread per core in.
    env = {"LANG": "C.UTF-8", "OPENBLAS_NUM_THREADS": "1"}
    with _XLSX_READS:
        try:
            done = subprocess.run([sys.executable, "-I", XLSX_READER], input=data, capture_output=True,
                                  env=env, timeout=XLSX_READ_SECS, check=False)
        except subprocess.TimeoutExpired:
            raise SandboxRefused(f"{path} could not be read as a table: it takes too long to open") from None
    try:
        reply = json.loads(done.stdout)
    except ValueError:  # killed at a limit, or out of memory before it could say so
        raise SandboxRefused(f"{path} could not be read as a table: it takes too much time or memory to open") from None
    if "refused" in reply:
        raise SandboxRefused(f"{path} could not be read as a table: {reply['refused']}")
    if reply["extras"]:
        raise NotPlainTable(f"{path} has {' and '.join(reply['extras'])}, which saving it as a table would lose")
    return reply["rows"]


def table_from_bytes(path: str, data: bytes) -> tuple[list[str], list[list[Cell]]]:
    """A .csv or .xlsx file's header and rows (the first worksheet), or SandboxRefused if it is not one. A workbook
    with formulas, other sheets, charts or pictures is NotPlainTable: its cells alone are not the file."""
    ext = os.path.splitext(path)[1].lower()
    if ext not in TABLE_FORMATS:
        raise SandboxRefused(f"{path}: a table is read from .xlsx or .csv")
    if ext == ".xlsx":
        raw = _read_xlsx(path, data)
    else:
        try:
            raw = list(csv.reader(io.StringIO(data.decode("utf-8-sig"))))
        except Exception as e:  # noqa: BLE001 — any unreadable file is the same answer to the model
            raise SandboxRefused(f"{path} could not be read as a table ({type(e).__name__})") from None
    raw = [r for r in raw if any(v is not None and str(v).strip() for v in r)]
    if not raw:
        raise SandboxRefused(f"{path} has no header row")
    header = ["" if v is None else str(v).strip() for v in raw[0]]
    while header and not header[-1]:
        header.pop()

    def cell(v):
        return v if v is None or isinstance(v, str | int | float | bool) else str(v)
    rows = [[cell(v) for v in r[:len(header)]] + [None] * (len(header) - len(r)) for r in raw[1:]]
    return header, rows


def ends_in_total(rows: list[list[Cell]]) -> bool:
    """Whether the last row is a Total row the code wrote itself, so a re-save adds none."""
    return bool(rows) and any(isinstance(v, str) and v.strip().casefold() == "total" for v in rows[-1])


def same_header(header: list[str], columns: list[TableColumn]) -> bool:
    return [h.casefold() for h in header] == [c.name.strip().casefold() for c in columns]


def past_two_decimals(header: list[str], rows: list[list[Cell]]) -> list[str]:
    """For each column holding a number with more than two decimals, its header and the first such number."""
    found = []
    for j, name in enumerate(header):
        for r in rows:
            v = r[j]
            if isinstance(v, bool) or not isinstance(v, str | float):
                continue
            try:
                d = Decimal(repr(v) if isinstance(v, float) else v.strip())
            except InvalidOperation:
                continue
            exp = d.as_tuple().exponent
            if isinstance(exp, int) and exp < -2:
                found.append(f"{name} {v}")
                break
    return found


def confine(work: str, rel: str):
    """`sandbox_backend.confine`, refusing with the error the model reads back."""
    try:
        return sandbox_backend.confine(work, rel)
    except SandboxError as e:
        raise SandboxRefused(str(e)) from None


def _size(text: str) -> int:
    """The length of `text` in JavaScript's characters, where an emoji is two."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def _clip(text: str, limit: int = OUTPUT_MAX_CHARS, *, keep_end: bool = True) -> str:
    """`text` within `limit` by `_size`: its start and its end, with the number of characters missing between them. A
    run's last line often says whether it worked. `keep_end=False` is for text that is itself only a start, whose last
    characters are not the real end."""
    if _size(text) <= limit:
        return text
    units = text.encode("utf-16-le", "surrogatepass")
    room = limit - 100  # for the line that says what is missing
    end_room = room // 2 if keep_end else 0
    # "ignore" drops half an emoji at either edge of the cut.
    start = units[: 2 * (room - end_room)].decode("utf-16-le", "ignore")
    end = units[len(units) - 2 * end_room:].decode("utf-16-le", "ignore")
    missing = len(text) - len(start) - len(end)
    if not keep_end:
        return f"{start}\n… [{missing} more characters cut]"
    return f"{start}\n… [{missing} more characters cut here; the end of the output follows]\n{end}"


def _run_reply(first: str, stdout: str, stderr: str, after: list[str], *, keep_end: bool = True) -> str:
    """What a run answers, within REPLY_MAX_CHARS: its first line, both streams, then the files and notes."""
    last = _clip("\n".join(after), AFTER_MAX_CHARS, keep_end=False)
    err = _clip(stderr, STDERR_MAX_CHARS, keep_end=keep_end)
    room = REPLY_MAX_CHARS - _size(first) - _size(err) - _size(last) - 30  # 30 for the labels and line breaks
    out = _clip(stdout, min(OUTPUT_MAX_CHARS, room), keep_end=keep_end)
    return "\n".join(part for part in (first, out and f"stdout:\n{out}", err and f"stderr:\n{err}", last) if part)


def run_timeout(asked: str | None) -> float:
    """The seconds a command gets: what the caller asked, at most `RUN_TIMEOUT_MAX_SECS`, or the default when it
    asked nothing or nothing usable."""
    try:
        secs = float(asked) if asked is not None and asked.strip() else RUN_TIMEOUT_SECS
    except ValueError:
        secs = RUN_TIMEOUT_SECS
    if not secs > 0:  # also NaN
        secs = RUN_TIMEOUT_SECS
    return min(secs, RUN_TIMEOUT_MAX_SECS)


def _files(backend: SandboxBackend, h: Handle, limit: int) -> list[tuple[str, int]]:
    """The workspace's files and sizes, without write_table's own column records."""
    return [(rel, size) for rel, size in backend.list(h, limit) if not rel.startswith(SCHEMA_DIR + "/")]


def _listing(backend: SandboxBackend, h: Handle, limit: int = 50) -> list[str]:
    files = _files(backend, h, limit + 1)
    out = [f"{rel} ({size} bytes)" for rel, size in files[:limit]]
    if len(files) > limit:
        out.append("…")
    return out


def _background_hint(backend_name: str) -> str:
    """What a stopped command's reply tells the model to do instead: start the job in the background with its output in
    a log, and read the log on a later call. A backgrounded job outlives its call on e2b and docker (the backend
    contract's test_a_backgrounded_job_outlives_its_call_and_its_log_is_read_later); bwrap ends every process with
    the call, so there the hint would send the model after a log that never fills."""
    if backend_name == "bwrap":
        return ""
    return (" For a job that needs longer, start it in the background with its output in a log, as"
            " `your-command > job.log 2>&1 &`, then read job.log on a later call to see how it is going.")


def files_lifetime(idle_secs: int, backend_name: str) -> str:
    """What the model is told about how long its files last. Every backend's workspace goes once the conversation is
    unused for `idle_secs` (the service's idle sweep). The docker backend's also goes when the Docker daemon or its
    host restarts, since the workspace is the container's tmpfs; a restart of the service itself keeps it."""
    hours = idle_secs / 3600
    span = f"{hours:g} hour{'' if hours == 1 else 's'}" if idle_secs >= 3600 else f"{max(1, idle_secs // 60)} minutes"
    note = f"Files you write stay until this conversation has gone {span} unused"
    if backend_name == "docker":
        note += ", or the machine running the sandbox restarts or needs the room for another conversation"
    return note + "."


def build_sandbox_server(
    *,
    backend: SandboxBackend,
    sandbox_on: Callable[[], bool],
    principal_for: Callable[[str | None, str | None], str],
    log_event: Callable[..., None],
    idle_secs: int,
) -> MCPServer:
    """The MCP server. `principal_for(authorization, subject)` is `require_user` (raises on a bad token);
    `backend` is where the conversation's code runs and its files live (`sandbox_backend.py`)."""

    server = MCPServer(
        name="sandbox",
        instructions=(
            "A private workspace for this conversation, with Python 3 (numpy, pandas, matplotlib) and a "
            "shell. It has no internet: look things up with web search first, then compute here. "
            + files_lifetime(idle_secs, backend.name)
        ),
    )

    def _caller(ctx: Context) -> tuple[str, str]:
        headers = ctx.headers or {}
        principal = principal_for(headers.get("authorization"), headers.get("x-agent-subject"))
        session = (headers.get("x-agent-session") or "").strip()
        if not session or len(session) > SESSION_MAX_CHARS:
            raise SandboxRefused("no conversation named (X-Agent-Session)")
        if not sandbox_on():
            raise SandboxRefused("the sandbox is off on this deployment")
        return principal, session

    def _timeout(ctx: Context) -> float:
        return run_timeout((ctx.headers or {}).get("x-agent-sandbox-timeout"))

    def _handle(ctx: Context, tool: str) -> tuple[str, Handle]:
        """The conversation's sandbox, made if it has none. Called on a worker thread: on a full host connect waits
        there for a slot, and tells chat so through the call's MCP progress."""
        principal, session = _caller(ctx)
        return principal, backend.connect(principal, session, Tier.RUN_CODE, on_wait=_progress(ctx), tool=tool)

    def _progress(ctx: Context) -> OnWait:
        def say(text: str) -> None:
            try:
                from_thread.run(ctx.report_progress, 0, None, text)
            except Exception:  # noqa: BLE001 — a status chat missed must not fail the call it describes
                pass
        return say

    def _existing(ctx: Context) -> Handle | None:
        """The conversation's sandbox if it has one. A read needs no new sandbox: on E2B that is a microVM held
        for minutes just to answer "empty", and on a full host a busy error instead."""
        principal, session = _caller(ctx)
        return backend.find(principal, session, Tier.RUN_CODE)

    def _refusing(fn: Callable[[], str]) -> str:
        try:
            return fn()
        except SandboxError as e:
            raise SandboxRefused(str(e)) from None

    def _tables(h: Handle, written: list[str], tool: str, principal: str) -> list[str]:
        """What happened to each table the code wrote. One whose header matches the columns write_table saved for
        that path is saved again through them; one with no saved columns and a number past two decimals gets a
        line saying how to save it with write_table."""
        notes = []
        for rel in written:
            if os.path.splitext(rel)[1].lower() not in TABLE_FORMATS:
                continue
            try:
                saved = json.loads(backend.read(h, schema_path(rel), 100_000))
                columns = [TableColumn(**c) for c in saved["columns"]]
                totals = [t for t in saved.get("totals") or [] if isinstance(t, str)]
            except (SandboxError, ValueError, KeyError, TypeError, AttributeError):
                columns, totals = [], []
            try:
                header, rows = table_from_bytes(rel, backend.read(h, rel, WRITE_MAX_BYTES))
            except NotPlainTable as e:
                if columns:
                    log_event("sandbox_mcp.call", tool=tool, principal=principal, outcome="table_kept")
                    notes.append(f"{e}, so it was left as the code wrote it and its money is not rounded")
                continue
            except (SandboxError, SandboxRefused):
                continue
            if columns and same_header(header, columns):
                try:
                    data = table_bytes(rel, columns, rows, None if ends_in_total(rows) else totals or None)
                except SandboxRefused as e:
                    log_event("sandbox_mcp.call", tool=tool, principal=principal, outcome="table_kept")
                    notes.append(f"{rel} has write_table's columns but could not be saved through them: {e}")
                    continue
                if table_from_bytes(rel, data) == (header, rows):
                    continue  # already as write_table writes it: untouched by the run, or the code rounded it
                backend.write(h, rel, data)
                money = [c.name for c in columns if c.type == "money"]
                log_event("sandbox_mcp.call", tool=tool, principal=principal, outcome="table_resaved",
                          rows=len(rows), money_columns=len(money))
                tail = f"; money in {', '.join(money)} at two decimals" if money else ""
                notes.append(f"{rel} was saved again with the columns write_table gave it{tail}")
                continue
            past = past_two_decimals(header, rows)
            if past:
                log_event("sandbox_mcp.call", tool=tool, principal=principal, outcome="table_noted")
                notes.append(
                    f"{rel} has numbers past two decimals ({', '.join(past[:3])}). If a column is money, save the "
                    f"file again with write_table, path and from_file both \"{rel}\", giving each of its columns "
                    f"({', '.join(header)}) a type.")
        return notes

    def _run(h: Handle, argv: list[str], tool: str, principal: str, timeout: float, stdin: str | None = None) -> str:
        before = set(_files(backend, h, 501))
        # Every table write_table typed is checked after the run, not only those whose size moved: an overwrite
        # that keeps the byte count would otherwise reach the person unrounded.
        typed = [rel[len(SCHEMA_DIR) + 1:-len(".json")] for rel, _ in backend.list(h, 501)
                 if rel.startswith(SCHEMA_DIR + "/") and rel.endswith(".json")]
        res = backend.exec(h, argv, timeout, stdin=stdin)
        if res.timed_out:
            log_event("sandbox_mcp.call", tool=tool, principal=principal, outcome="timeout", ms=res.ms)
            return f"Stopped after {timeout:g} s without finishing.{_background_hint(backend.name)}\n{_clip(res.stdout)}"
        if res.cut:
            log_event("sandbox_mcp.call", tool=tool, principal=principal, outcome="output_limit", ms=res.ms)
            return _run_reply(
                "Stopped before it finished: it printed more than the sandbox's output limit, so only the start is below."
                " Print less, or send the output to a file and read the part you need.",
                res.stdout, res.stderr, [], keep_end=False)
        log_event("sandbox_mcp.call", tool=tool, principal=principal, outcome="exit", code=res.code, ms=res.ms)
        written = [(rel, size) for rel, size in _files(backend, h, 501) if (rel, size) not in before]
        changed = [rel for rel, _ in written]
        present = {rel for rel, _ in _files(backend, h, 501)}
        notes = _tables(h, changed + [t for t in typed if t in present and t not in changed], tool, principal)
        # Sizes read after the tables are saved again, so the list names what the person will get.
        sizes = dict(_files(backend, h, 501))
        new = [f"{rel} ({sizes.get(rel, size)} bytes)" for rel, size in written]
        files = ["new files: " + ", ".join(new[:20])] if new else []
        return _run_reply(f"exit code {res.code} ({res.ms} ms)", res.stdout, res.stderr, files + notes)

    @server.tool(
        description="Run Python 3 code in this conversation's workspace and return what it printed. "
        "Print the values you need; the last expression is not echoed. No internet.",
        annotations=ToolAnnotations(title="Run code", read_only_hint=False, destructive_hint=False,
                                    open_world_hint=False),
    )
    async def run_code(code: str, ctx: Context) -> str:
        def go() -> str:
            principal, h = _handle(ctx, "run_code")
            # The code arrives on stdin, so nothing is written into the workspace on its behalf.
            return _run(h, ["python3", "-"], "run_code", principal, _timeout(ctx), stdin=code)
        return await to_thread.run_sync(lambda: _refusing(go))

    @server.tool(
        description="Run a shell command (bash) in this conversation's workspace. No internet.",
        annotations=ToolAnnotations(title="Run command", read_only_hint=False, destructive_hint=False,
                                    open_world_hint=False),
    )
    async def run_command(command: str, ctx: Context) -> str:
        def go() -> str:
            principal, h = _handle(ctx, "run_command")
            return _run(h, ["bash", "-c", command], "run_command", principal, _timeout(ctx))
        return await to_thread.run_sync(lambda: _refusing(go))

    @server.tool(
        description="Read a text file from this conversation's workspace.",
        annotations=ToolAnnotations(title="Read file", read_only_hint=True, open_world_hint=False),
    )
    async def read_file(path: str, ctx: Context) -> str:
        def go() -> str:
            h = _existing(ctx)
            if h is None:
                raise SandboxError("not a file")
            # A file past READ_MAX_BYTES is read only to there, so the last characters may not be its end.
            return _clip(backend.read(h, path, READ_MAX_BYTES).decode("utf-8", "replace"), keep_end=False)
        return await to_thread.run_sync(lambda: _refusing(go))

    @server.tool(
        description="Write a text file into this conversation's workspace, replacing it if it exists. A table "
        "goes through write_table. An Excel, Word, PowerPoint or PDF file is not text and is refused here: make "
        "it with run_code (openpyxl, python-docx, python-pptx, reportlab).",
        annotations=ToolAnnotations(title="Write file", read_only_hint=False, destructive_hint=True,
                                    open_world_hint=False),
    )
    async def write_file(path: str, content: str, ctx: Context) -> str:
        def go() -> str:
            # Refused before a sandbox is made: the call can never produce a file that opens.
            library = BINARY_DOCUMENTS.get(os.path.splitext(path)[1].lower())
            if library:
                table = "For a table, call write_table. Otherwise make" if library.startswith("openpyxl") else "Make"
                raise SandboxRefused(
                    f"{path} is not a text format, so write_file would store text that will not open as one. "
                    f"{table} it with run_code using {library}, save it to {path}, and link only a file that exists.")
            _, h = _handle(ctx, "write_file")
            data = content.encode("utf-8")
            if len(data) > WRITE_MAX_BYTES:
                raise SandboxRefused(f"content is {len(data)} bytes, over the {WRITE_MAX_BYTES} limit")
            backend.write(h, path, data)
            return f"wrote {path} ({len(data)} bytes)"
        return await to_thread.run_sync(lambda: _refusing(go))

    @server.tool(
        description="Save a table as a spreadsheet (.xlsx) or a CSV in this conversation's workspace, replacing it "
        "if it exists. Give each column a type: money (rounded half-up to two decimals and shown with two), number "
        "or integer (written as given), or text. rows holds each row's cells in column order; pass amounts as "
        "numbers. Or, for a table your code computed, give from_file instead of rows: a .csv or .xlsx in the "
        "workspace whose header row names the columns in order. totals names the columns to sum in a Total row. "
        "Use this for every table the person will open; use run_code for charts and other formats.",
        annotations=ToolAnnotations(title="Write table", read_only_hint=False, destructive_hint=True,
                                    open_world_hint=False),
    )
    async def write_table(path: str, columns: list[TableColumn], ctx: Context, rows: list[list[Cell]] | None = None,
                          from_file: str | None = None, totals: list[str] | None = None) -> str:
        def go() -> str:
            if from_file is None:
                # No rows is an empty table: the model often names the columns before its code computes the
                # rows, and those columns are what a later overwrite is saved again through.
                rows_ = rows or []
                # Built before a sandbox is made, so a table that cannot be written costs no sandbox.
                data = table_bytes(path, columns, rows_, totals)
                if len(data) > WRITE_MAX_BYTES:
                    raise SandboxRefused(f"the table is {len(data)} bytes, over the {WRITE_MAX_BYTES} limit")
                principal, h = _handle(ctx, "write_table")
                n = len(rows_)
            elif rows is None:
                principal, h = _handle(ctx, "write_table")
                header, body = table_from_bytes(from_file, backend.read(h, from_file, WRITE_MAX_BYTES))
                if not same_header(header, columns):
                    raise SandboxRefused(f"{from_file}'s header is {header}; give one column per header cell, "
                                         "in that order")
                data = table_bytes(path, columns, body, totals)
                if len(data) > WRITE_MAX_BYTES:
                    raise SandboxRefused(f"the table is {len(data)} bytes, over the {WRITE_MAX_BYTES} limit")
                n = len(body)
            else:
                raise SandboxRefused("give rows or from_file, not both")
            backend.write(h, path, data)
            backend.write(h, schema_path(path), json.dumps({"columns": [c.model_dump() for c in columns],
                                                         "totals": totals or []}).encode())
            money = [c.name for c in columns if c.type == "money"]
            log_event("sandbox_mcp.call", tool="write_table", principal=principal, outcome="wrote",
                      rows=n, money_columns=len(money), from_file=from_file is not None)
            note = f"; money in {', '.join(money)} at two decimals" if money else ""
            return f"wrote {path} ({n} rows, {len(data)} bytes{note})"
        return await to_thread.run_sync(lambda: _refusing(go))

    @server.tool(
        description="Place a file, given as base64, in this conversation's workspace, replacing it if it exists. "
        "Chat calls this itself to put the person's attachments under attachments/ before the code runs; it is "
        "not offered to the model, which writes text with write_file.",
        annotations=ToolAnnotations(title="Put file", read_only_hint=False, destructive_hint=True,
                                    open_world_hint=False),
    )
    async def put_file(path: str, content_base64: str, ctx: Context) -> str:
        def go() -> str:
            # Checked before decoding, so an oversized call costs no decode and no sandbox.
            if len(content_base64) > 4 * ((PUT_MAX_BYTES + 2) // 3):
                raise SandboxRefused(f"content is over the {PUT_MAX_BYTES}-byte limit")
            try:
                data = base64.b64decode(content_base64, validate=True)
            except (binascii.Error, ValueError):
                raise SandboxRefused("content_base64 is not valid base64") from None
            if len(data) > PUT_MAX_BYTES:
                raise SandboxRefused(f"content is over the {PUT_MAX_BYTES}-byte limit")
            _, h = _handle(ctx, "put_file")
            backend.write(h, path, data)
            return f"put {path} ({len(data)} bytes)"
        return await to_thread.run_sync(lambda: _refusing(go))

    @server.tool(
        description="List the files in this conversation's workspace.",
        annotations=ToolAnnotations(title="List files", read_only_hint=True, open_world_hint=False),
    )
    async def list_files(ctx: Context) -> str:
        def go() -> str:
            h = _existing(ctx)
            files = _listing(backend, h) if h is not None else []
            return "\n".join(files) if files else "The workspace is empty."
        return await to_thread.run_sync(lambda: _refusing(go))

    return server


def sandbox_http_app(server: MCPServer):
    """The Starlette app to mount. Stateless, because chat opens a new connection per call; no Host check,
    because callers are servers holding a bearer token, not browsers. Each call is answered as an SSE stream
    rather than one JSON body, since a JSON body has no room for the progress a call waiting on a full host
    sends ahead of its result."""
    return server.streamable_http_app(
        streamable_http_path="/",
        json_response=False,
        stateless_http=True,
        max_request_body_size=REQUEST_MAX_BYTES,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
