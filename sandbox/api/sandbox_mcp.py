"""The per-conversation sandbox as an MCP server.

Chat already runs its own tool loop and already has web search. What it lacks is a place to run code. This module
serves a sandbox of the conversation's own as five MCP tools, so chat's model can search and then compute in one turn:

- The sandbox has no network at all. The code looks nothing up; chat's web search does that before it runs.
- The code's environment is a fixed set of names built from nothing (`sandbox_env`), so no secret of this service
  can reach it.

A sixth tool, `put_file`, is chat's own: it places the person's attachments, as bytes, before the code runs, and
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
import os
from collections.abc import Callable

import sandbox_backend
from anyio import from_thread, to_thread
from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import ToolAnnotations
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
# Chat caps a tool result at 8,000 characters; the rest of the reply is the exit line and the file list.
OUTPUT_MAX_CHARS = 6000
READ_MAX_BYTES = 200_000
WRITE_MAX_BYTES = 2_000_000
# Formats that are not text, so a write_file call naming one stores text no spreadsheet, word processor or PDF
# reader opens. Each maps to the guest library that makes it (sandbox/deploy/e2b-template/guest-libraries.txt).
BINARY_DOCUMENTS = {
    ".xlsx": "openpyxl", ".xlsm": "openpyxl", ".xls": "openpyxl (as .xlsx)",
    ".docx": "python-docx", ".doc": "python-docx (as .docx)",
    ".pptx": "python-pptx", ".ppt": "python-pptx (as .pptx)",
    ".pdf": "reportlab",
}
# One file chat places for the code: a person's attachment, at most the size chat seeds (web sandboxAttachments.ts).
PUT_MAX_BYTES = int(os.environ.get("AGENT_ATTACHMENT_MAX_BYTES", str(10 * 1000 * 1000)))
# One call's request body: a put's base64 (4/3 of its bytes) and the JSON-RPC around it. The SDK's own default, 4 MiB,
# would refuse any file over about 3 MB with a bare 413.
REQUEST_MAX_BYTES = 4 * ((PUT_MAX_BYTES + 2) // 3) + 64 * 1024
SESSION_MAX_CHARS = 200


class SandboxRefused(ToolError):
    """A call the sandbox will not run, with the reason the model reads back. A ToolError, so the SDK keeps
    its text in the error result; any other exception reaches the client as a bare "Error executing tool"."""


def confine(work: str, rel: str):
    """`sandbox_backend.confine`, refusing with the error the model reads back."""
    try:
        return sandbox_backend.confine(work, rel)
    except SandboxError as e:
        raise SandboxRefused(str(e)) from None


def _clip(text: str, limit: int = OUTPUT_MAX_CHARS) -> str:
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n… [{len(text) - limit} more characters cut]"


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


def _listing(backend: SandboxBackend, h: Handle, limit: int = 50) -> list[str]:
    files = backend.list(h, limit + 1)
    out = [f"{rel} ({size} bytes)" for rel, size in files[:limit]]
    if len(files) > limit:
        out.append("…")
    return out


def files_lifetime(idle_secs: int, backend_name: str) -> str:
    """What the model is told about how long its files last. Every backend's workspace goes once the conversation is
    unused for `idle_secs` (the service's idle sweep). The docker backend's also goes when the Docker daemon or its
    host restarts, since the workspace is the container's tmpfs; a restart of the service itself keeps it."""
    hours = idle_secs / 3600
    span = f"{hours:g} hour{'' if hours == 1 else 's'}" if idle_secs >= 3600 else f"{max(1, idle_secs // 60)} minutes"
    note = f"Files you write stay until this conversation has gone {span} unused"
    if backend_name == "docker":
        note += ", or the machine running the sandbox restarts"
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

    def _run(h: Handle, argv: list[str], tool: str, principal: str, timeout: float, stdin: str | None = None) -> str:
        before = set(_listing(backend, h, limit=500))
        res = backend.exec(h, argv, timeout, stdin=stdin)
        if res.timed_out:
            log_event("sandbox_mcp.call", tool=tool, principal=principal, outcome="timeout", ms=res.ms)
            return f"Stopped after {timeout:g} s without finishing.\n{_clip(res.stdout)}"
        log_event("sandbox_mcp.call", tool=tool, principal=principal, outcome="exit", code=res.code, ms=res.ms)
        new = [f for f in _listing(backend, h, limit=500) if f not in before]
        parts = [f"exit code {res.code} ({res.ms} ms)"]
        if res.stdout:
            parts.append("stdout:\n" + _clip(res.stdout))
        if res.stderr:
            parts.append("stderr:\n" + _clip(res.stderr, 2000))
        if new:
            parts.append("new files: " + ", ".join(new[:20]))
        return "\n".join(parts)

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
            return _clip(backend.read(h, path, READ_MAX_BYTES).decode("utf-8", "replace"))
        return await to_thread.run_sync(lambda: _refusing(go))

    @server.tool(
        description="Write a text file into this conversation's workspace, replacing it if it exists. An Excel, "
        "Word, PowerPoint or PDF file is not text and is refused here: make it with run_code (openpyxl, python-docx, "
        "python-pptx, reportlab).",
        annotations=ToolAnnotations(title="Write file", read_only_hint=False, destructive_hint=True,
                                    open_world_hint=False),
    )
    async def write_file(path: str, content: str, ctx: Context) -> str:
        def go() -> str:
            # Refused before a sandbox is made: the call can never produce a file that opens.
            library = BINARY_DOCUMENTS.get(os.path.splitext(path)[1].lower())
            if library:
                raise SandboxRefused(
                    f"{path} is not a text format, so write_file would store text that will not open as one. "
                    f"Make it with run_code using {library}, save it to {path}, and link only a file that exists.")
            _, h = _handle(ctx, "write_file")
            data = content.encode("utf-8")
            if len(data) > WRITE_MAX_BYTES:
                raise SandboxRefused(f"content is {len(data)} bytes, over the {WRITE_MAX_BYTES} limit")
            backend.write(h, path, data)
            return f"wrote {path} ({len(data)} bytes)"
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
