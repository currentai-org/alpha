"""The sandbox's MCP face, through the real app: auth, the bwrap box, no network, no secrets.

Each test speaks JSON-RPC to `/mcp/` the way chat's client does (stateless, each reply an SSE stream). The box tests
need bwrap and skip without it; CI installs it (ci.yml's sandbox tests job).
"""

import contextlib
import io
import json
import re
import resource
import shutil
import time
import zipfile

import app
import openpyxl
import pytest
import sandbox_mcp
from fastapi.testclient import TestClient
from starlette.applications import Starlette
from starlette.routing import Mount

needs_bwrap = pytest.mark.skipif(shutil.which("bwrap") is None, reason="bwrap not installed")

HEADERS = {
    "accept": "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": "2025-06-18",
    "x-agent-session": "conv-1",
}


@pytest.fixture(scope="module")
def _shared():
    # The app's own lifespan closes the module-wide store on exit, and the SDK's session manager runs once
    # per instance, so the module shares one client whose lifespan enters only the MCP transport.
    @contextlib.asynccontextmanager
    async def mcp_only(_):
        async with app._SANDBOX_MCP.session_manager.run():
            yield
    with TestClient(Starlette(routes=[Mount("/", app.app)], lifespan=mcp_only)) as tc:
        yield tc


@pytest.fixture
def client(_shared, monkeypatch):
    monkeypatch.setattr(app, "SANDBOX", "bwrap")
    monkeypatch.setattr(app, "AUTH_DISABLED", True)
    # prlimit's --nproc counts every process of the uid; a developer desktop runs more than the box allows.
    monkeypatch.setattr(app, "RLIMIT_ENABLED", False)
    return _shared


def messages(r):
    """Every JSON-RPC message in a reply: the SSE stream's `data:` lines, or a plain JSON body."""
    if r.headers.get("content-type", "").startswith("application/json"):
        return [r.json()]
    return [json.loads(line[5:]) for line in r.text.splitlines() if line.startswith("data:") and line[5:].strip()]


def rpc(r):
    """The reply's response: the one message carrying an id."""
    return next(m for m in messages(r) if "id" in m)


def call(tc, name, arguments, headers=HEADERS):
    r = tc.post("/mcp/", headers=headers, json={
        "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments},
    })
    assert r.status_code == 200, r.text
    result = rpc(r)["result"]
    return result["isError"], result["content"][0]["text"]


def test_lists_seven_tools_and_marks_only_reads_read_only(client):
    r = client.post("/mcp/", headers=HEADERS, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    tools = {t["name"]: t for t in rpc(r)["result"]["tools"]}
    assert set(tools) == {"run_code", "run_command", "read_file", "write_file", "write_table", "list_files", "put_file"}
    read_only = {
        n for n, t in tools.items()
        if t.get("annotations", {}).get("readOnlyHint") and t.get("annotations", {}).get("openWorldHint") is False
    }
    # chat asks before any tool without readOnlyHint and openWorldHint false (web mcp/serverTools.ts isReadOnly)
    assert read_only == {"read_file", "list_files"}


def test_refuses_a_request_without_a_bearer_token(client, monkeypatch):
    monkeypatch.setattr(app, "AUTH_DISABLED", False)
    r = client.post("/mcp/", headers=HEADERS, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    assert r.status_code == 401


def test_refuses_a_guest_when_the_deployment_requires_an_account(client, monkeypatch):
    """With AGENT_REQUIRE_ACCOUNT on, a call chat did not mark as a signed-in account is refused
    before the MCP transport reads it, and one it did mark gets through."""
    monkeypatch.setattr(app, "REQUIRE_ACCOUNT", True)
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
    assert client.post("/mcp/", headers=HEADERS, json=body).status_code == 403
    assert client.post("/mcp/", headers={**HEADERS, "x-agent-account": "guest"}, json=body).status_code == 403
    r = client.post("/mcp/", headers={**HEADERS, "x-agent-account": "user"}, json=body)
    assert r.status_code == 200, r.text


@needs_bwrap
def test_run_code_returns_what_the_code_printed(client):
    is_error, text = call(client, "run_code", {"code": "from datetime import date\nprint((date(2026,10,28)-date(2026,10,20)).days)"})
    assert not is_error
    assert "exit code 0" in text and "stdout:\n8\n" in text


@needs_bwrap
def test_code_has_no_network_not_even_an_allowlisted_host(client):
    is_error, text = call(client, "run_command", {
        "command": "curl -sS -m 3 https://www.aipotluck.org >/dev/null && echo REACHED || echo BLOCKED; "
                   "curl -sS -m 3 http://1.1.1.1 >/dev/null && echo REACHED || echo BLOCKED",
    })
    assert not is_error
    assert "REACHED" not in text and text.count("BLOCKED") == 2


@needs_bwrap
def test_code_sees_no_service_secret(client, monkeypatch):
    monkeypatch.setenv("AGENT_SERVICE_TOKEN", "should-never-reach-the-box")
    monkeypatch.setenv("WEBUI_SECRET_KEY", "nor-this")
    _, text = call(client, "run_command", {"command": "env; cat /proc/1/environ 2>/dev/null | tr '\\0' '\\n'"})
    assert "should-never-reach-the-box" not in text and "nor-this" not in text


@needs_bwrap
def test_a_file_written_by_code_is_read_back_in_a_later_call(client):
    call(client, "run_code", {"code": "open('answer.txt','w').write('16 days')"})
    is_error, text = call(client, "read_file", {"path": "answer.txt"})
    assert not is_error and text == "16 days"
    _, listing = call(client, "list_files", {})
    assert "answer.txt" in listing


def test_listing_or_reading_a_fresh_conversation_starts_no_sandbox(client, monkeypatch):
    """On E2B a connect starts a microVM that stays up for a while; a read with nothing to read needs none."""
    made = []
    monkeypatch.setattr(app.SANDBOX_BACKEND, "connect", lambda *a, **k: made.append(a))
    fresh = {**HEADERS, "x-agent-session": "conv-never-used"}
    is_error, listing = call(client, "list_files", {}, headers=fresh)
    assert not is_error and listing == "The workspace is empty."
    is_error, text = call(client, "read_file", {"path": "notes.txt"}, headers=fresh)
    assert is_error and "not a file" in text
    assert made == [], "a read-only tool created a sandbox"


@needs_bwrap
def test_two_conversations_do_not_share_a_workspace(client):
    call(client, "write_file", {"path": "mine.txt", "content": "conv-1"})
    other = {**HEADERS, "x-agent-session": "conv-2"}
    is_error, text = call(client, "read_file", {"path": "mine.txt"}, headers=other)
    assert is_error and "not a file" in text


def test_write_file_refuses_an_office_or_pdf_name_and_points_at_run_code(client):
    for path, library in [("expenses.xlsx", "openpyxl"), ("letter.DOCX", "python-docx"), ("note.pdf", "reportlab"),
                          ("deck.pptx", "python-pptx")]:
        is_error, text = call(client, "write_file", {"path": path, "content": "Category,Amount\nRent,1299.53\n"})
        assert is_error, f"{path} was written as text"
        assert "run_code" in text and library in text, text


@needs_bwrap
def test_write_file_still_writes_a_csv(client):
    is_error, text = call(client, "write_file", {"path": "expenses.csv", "content": "Category,Amount\nRent,1299.53\n"})
    assert not is_error, text


EXPENSES = [sandbox_mcp.TableColumn(name="Item"), sandbox_mcp.TableColumn(name="Hours", type="number"),
            sandbox_mcp.TableColumn(name="Rate", type="number"), sandbox_mcp.TableColumn(name="Days", type="integer"),
            sandbox_mcp.TableColumn(name="Net", type="money"), sandbox_mcp.TableColumn(name="VAT", type="money")]
# What a model computes in floats: 1299.53 * 0.2 is 259.906, 0.1 * 871 is 87.10000000000001, 1.005 is 1.00499999...
EXPENSE_ROWS = [["Rent", 37.5, 0.075, 3, 1299.53, 1299.53 * 0.2],
                ["Hosting", "12.25", "0.2", "2", 0.1 * 871, "0.125"],
                ["Fees", None, None, None, 1.005, 2.5]]


def test_write_table_csv_gives_money_two_decimals_half_up_and_leaves_other_numbers_as_written():
    text = sandbox_mcp.table_bytes("expenses.csv", EXPENSES, EXPENSE_ROWS, totals=["Hours", "Net", "VAT"]).decode()
    assert text.splitlines() == [
        "Item,Hours,Rate,Days,Net,VAT",
        "Rent,37.5,0.075,3,1299.53,259.91",
        "Hosting,12.25,0.2,2,87.10,0.13",
        "Fees,,,,1.01,2.50",
        "Total,49.75,,,1387.64,262.54",
    ]


def test_write_table_xlsx_stores_money_rounded_with_a_two_decimal_format_and_other_numbers_untouched():
    import io

    import openpyxl
    data = sandbox_mcp.table_bytes("expenses.xlsx", EXPENSES, EXPENSE_ROWS, totals=["Net"])
    ws = openpyxl.load_workbook(io.BytesIO(data)).active
    rows = list(ws.iter_rows(values_only=True))
    assert rows[0] == ("Item", "Hours", "Rate", "Days", "Net", "VAT")
    assert rows[1] == ("Rent", 37.5, 0.075, 3, 1299.53, 259.91)
    assert rows[2] == ("Hosting", 12.25, 0.2, 2, 87.1, 0.13)
    assert rows[4] == ("Total", None, None, None, 1387.64, None)
    money = {ws.cell(row=r, column=c).number_format for r in range(2, 6) for c in (5, 6)} - {"General"}
    assert money == {"#,##0.00"}
    assert ws.cell(row=2, column=6).number_format == "#,##0.00"
    assert {ws.cell(row=r, column=c).number_format for r in range(2, 5) for c in (2, 3, 4)} == {"General"}


def test_write_table_refuses_what_it_cannot_write_and_says_what_to_fix():
    cols = [sandbox_mcp.TableColumn(name="Item"), sandbox_mcp.TableColumn(name="Net", type="money")]
    for path, rows, totals, says in [
        ("t.csv", [["Rent", "€1,299.53"]], None, "not a number"),
        ("t.csv", [["Rent"]], None, "row 1 has 1 cells for 2 columns"),
        ("t.csv", [["Rent", True]], None, "not a number"),
        ("t.csv", [["Rent", "nan"]], None, "not a finite number"),
        ("t.ods", [["Rent", 1]], None, ".xlsx or .csv"),
        ("t.csv", [["Rent", 1]], ["Gross"], "not columns"),
        ("t.csv", [["Rent", 1]], ["Item"], "a text column"),
    ]:
        with pytest.raises(sandbox_mcp.SandboxRefused, match=says):
            sandbox_mcp.table_bytes(path, cols, rows, totals)
    with pytest.raises(sandbox_mcp.SandboxRefused, match="not a whole number"):
        sandbox_mcp.table_bytes("t.csv", [sandbox_mcp.TableColumn(name="Days", type="integer")], [[2.5]])


def test_write_table_refuses_a_bad_table_before_any_sandbox_is_made(client, monkeypatch):
    made = []
    monkeypatch.setattr(app.SANDBOX_BACKEND, "connect", lambda *a, **k: made.append(a))
    is_error, text = call(client, "write_table", {
        "path": "t.csv", "columns": [{"name": "Net", "type": "money"}], "rows": [["twelve"]]})
    assert is_error and "not a number" in text
    assert made == []


@needs_bwrap
def test_write_table_saves_the_table_in_the_workspace(client):
    is_error, text = call(client, "write_table", {
        "path": "vat.csv", "columns": [{"name": "Item"}, {"name": "VAT", "type": "money"}],
        "rows": [["Rent", 259.906]], "totals": ["VAT"]})
    assert not is_error, text
    assert "money in VAT at two decimals" in text
    _, back = call(client, "read_file", {"path": "vat.csv"})
    assert back.splitlines() == ["Item,VAT", "Rent,259.91", "Total,259.91"]


def test_a_table_file_reads_back_as_its_header_and_rows_from_csv_and_xlsx():
    for path in ("t.csv", "t.xlsx"):
        data = sandbox_mcp.table_bytes(path, EXPENSES, EXPENSE_ROWS)
        header, rows = sandbox_mcp.table_from_bytes(path, data)
        assert header == ["Item", "Hours", "Rate", "Days", "Net", "VAT"]
        assert len(rows) == 3 and rows[0][0] == "Rent"
    with pytest.raises(sandbox_mcp.SandboxRefused, match="could not be read"):
        sandbox_mcp.table_from_bytes("t.xlsx", b"not a workbook")


def test_past_two_decimals_names_each_column_holding_float_error_and_nothing_else():
    rows = [["Rent", 4496.766, "1299.53", 3], ["Fees", 2.5, "87.09999999999999", 4]]
    assert sandbox_mcp.past_two_decimals(["Item", "Net", "VAT", "Days"], rows) == [
        "Net 4496.766", "VAT 87.09999999999999"]
    assert sandbox_mcp.past_two_decimals(["Item", "Net"], [["Rent", 12.5], ["Fees", "1.25"]]) == []


# A typed write_table before the rows exist, then code that computes them and overwrites the file.
OVERWRITE = """
import csv
with open('totals.csv', 'w', newline='') as f:
    w = csv.writer(f)
    w.writerow(['Category', 'Total Amount', '20% VAT'])
    w.writerow(['catering', 4496.766, 4496.766 * 0.2])
    w.writerow(['fees', 4138.643, 4138.643 * 0.2])
"""


@needs_bwrap
def test_code_overwriting_a_table_write_table_typed_is_saved_again_with_money_at_two_decimals(client):
    h = {**HEADERS, "x-agent-session": "conv-resave"}
    is_error, text = call(client, "write_table", {
        "path": "totals.csv", "rows": [],
        "columns": [{"name": "Category"}, {"name": "Total Amount", "type": "money"}, {"name": "20% VAT", "type": "money"}]},
        headers=h)
    assert not is_error, text
    is_error, text = call(client, "run_code", {"code": OVERWRITE}, headers=h)
    assert not is_error, text
    assert "totals.csv was saved again with the columns write_table gave it" in text
    _, back = call(client, "read_file", {"path": "totals.csv"}, headers=h)
    assert back.splitlines() == ["Category,Total Amount,20% VAT", "catering,4496.77,899.35", "fees,4138.64,827.73"]


@needs_bwrap
def test_code_writing_an_untyped_table_with_float_error_is_told_to_save_it_with_write_table(client):
    h = {**HEADERS, "x-agent-session": "conv-note"}
    is_error, text = call(client, "run_code", {"code": OVERWRITE}, headers=h)
    assert not is_error, text
    assert "totals.csv has numbers past two decimals (Total Amount 4496.766, 20% VAT 899.3532" in text
    assert 'path and from_file both "totals.csv"' in text
    _, back = call(client, "read_file", {"path": "totals.csv"}, headers=h)
    assert "4496.766" in back


@needs_bwrap
def test_write_table_from_a_file_the_code_made_saves_its_money_at_two_decimals(client):
    h = {**HEADERS, "x-agent-session": "conv-from-file"}
    call(client, "run_code", {"code": OVERWRITE}, headers=h)
    is_error, text = call(client, "write_table", {
        "path": "totals.xlsx", "from_file": "totals.csv", "totals": ["Total Amount"],
        "columns": [{"name": "Category"}, {"name": "Total Amount", "type": "money"}, {"name": "20% VAT", "type": "money"}]},
        headers=h)
    assert not is_error, text
    assert "wrote totals.xlsx (2 rows" in text
    _, listing = call(client, "list_files", {}, headers=h)
    assert "totals.xlsx" in listing and ".write_table" not in listing


@needs_bwrap
def test_write_table_with_no_rows_saves_an_empty_table_whose_columns_a_later_overwrite_is_saved_through(client):
    h = {**HEADERS, "x-agent-session": "conv-no-rows"}
    is_error, text = call(client, "write_table", {"path": "totals.csv", "columns": TYPED}, headers=h)
    assert not is_error and "wrote totals.csv (0 rows" in text, text
    is_error, text = call(client, "run_code", {"code": OVERWRITE}, headers=h)
    assert "totals.csv was saved again" in text, text


@needs_bwrap
def test_write_table_refuses_rows_and_from_file_together_and_a_header_that_does_not_match(client):
    h = {**HEADERS, "x-agent-session": "conv-from-file-bad"}
    call(client, "run_code", {"code": OVERWRITE}, headers=h)
    cols = [{"name": "Category"}, {"name": "Total", "type": "money"}]
    for args, says in [
        ({"path": "t.csv", "columns": cols, "rows": [], "from_file": "totals.csv"}, "not both"),
        ({"path": "t.csv", "columns": cols, "from_file": "totals.csv"}, "header is ['Category', 'Total Amount', '20% VAT']"),
        ({"path": "t.csv", "columns": cols, "from_file": "missing.csv"}, "not a file"),
    ]:
        is_error, text = call(client, "write_table", args, headers=h)
        assert is_error and says in text, (args, text)


def test_a_workbook_with_formulas_other_sheets_or_charts_is_not_read_as_a_plain_table():
    import io

    import openpyxl
    from openpyxl.chart import BarChart, Reference

    def book(fill):
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.append(["Item", "Net", "VAT"])
        ws.append(["Rent", 1299.534, 259.9068])
        fill(wb, ws)
        buf = io.BytesIO()
        wb.save(buf)
        return buf.getvalue()

    def chart(wb, ws):
        c = BarChart()
        c.add_data(Reference(ws, min_col=2, min_row=1, max_row=2), titles_from_data=True)
        ws.add_chart(c, "E2")

    for fill, says in [
        (lambda wb, ws: ws.__setitem__("C2", "=B2*0.2"), "formulas"),
        (lambda wb, ws: wb.create_sheet("Notes"), "more than one sheet"),
        (chart, "charts or pictures"),
        (lambda wb, ws: setattr(ws["B2"], "comment", openpyxl.comments.Comment("estimate", "author")), "cell comments"),
    ]:
        with pytest.raises(sandbox_mcp.NotPlainTable, match=says) as kept:
            sandbox_mcp.table_from_bytes("t.xlsx", book(fill))
        assert str(kept.value).count(" and ") == 0, kept.value  # each book holds one extra, named alone
    header, rows = sandbox_mcp.table_from_bytes("t.xlsx", book(lambda wb, ws: None))
    assert header == ["Item", "Net", "VAT"] and rows == [["Rent", 1299.534, 259.9068]]


TYPED = [{"name": "Category"}, {"name": "Total Amount", "type": "money"}, {"name": "20% VAT", "type": "money"}]


@needs_bwrap
def test_a_re_save_keeps_the_total_row_write_table_was_asked_for(client):
    h = {**HEADERS, "x-agent-session": "conv-resave-totals"}
    call(client, "write_table", {"path": "totals.csv", "rows": [], "columns": TYPED, "totals": ["Total Amount"]},
         headers=h)
    call(client, "run_code", {"code": OVERWRITE}, headers=h)
    _, back = call(client, "read_file", {"path": "totals.csv"}, headers=h)
    assert back.splitlines()[-1] == "Total,8635.41,"


@needs_bwrap
def test_an_overwrite_that_keeps_the_byte_count_is_still_saved_again(client):
    h = {**HEADERS, "x-agent-session": "conv-resave-same-size"}
    call(client, "write_table", {"path": "t.csv", "rows": [["a", 12.34]],
                                 "columns": [{"name": "Item"}, {"name": "Net", "type": "money"}]}, headers=h)
    # "a,1.234" is as long as the "a,12.34" write_table saved, so the overwrite keeps the file's byte count.
    is_error, text = call(client, "run_code", {"code": "open('t.csv', 'w').write('Item,Net\\r\\na,1.234\\r\\n')"},
                          headers=h)
    assert not is_error, text
    assert "t.csv was saved again" in text
    _, back = call(client, "read_file", {"path": "t.csv"}, headers=h)
    assert back.splitlines() == ["Item,Net", "a,1.23"]


@needs_bwrap
def test_a_run_that_leaves_a_typed_table_alone_says_nothing_about_it(client):
    h = {**HEADERS, "x-agent-session": "conv-resave-untouched"}
    call(client, "write_table", {"path": "t.csv", "rows": [["a", 12.34]],
                                 "columns": [{"name": "Item"}, {"name": "Net", "type": "money"}]}, headers=h)
    is_error, text = call(client, "run_code", {"code": "print(1)"}, headers=h)
    assert not is_error and "t.csv" not in text, text


def test_write_file_points_a_spreadsheet_at_write_table(client):
    is_error, text = call(client, "write_file", {"path": "expenses.xlsx", "content": "a,b"})
    assert is_error and "write_table" in text


def test_paths_outside_the_workspace_are_refused(client):
    for path in ("../../etc/passwd", "/etc/passwd"):
        is_error, text = call(client, "read_file", {"path": path})
        assert is_error and "outside the workspace" in text


def test_a_call_without_a_conversation_is_refused(client):
    headers = {k: v for k, v in HEADERS.items() if k != "x-agent-session"}
    is_error, text = call(client, "list_files", {}, headers=headers)
    assert is_error and "X-Agent-Session" in text


def test_refuses_to_run_when_the_deployment_has_no_sandbox(client, monkeypatch):
    monkeypatch.setattr(app, "SANDBOX", "off")
    is_error, text = call(client, "run_code", {"code": "print(1)"})
    assert is_error and "sandbox is off" in text


def test_confine_refuses_a_symlink_that_points_out(tmp_path):
    (tmp_path / "out").symlink_to("/etc")
    with pytest.raises(sandbox_mcp.SandboxRefused):
        sandbox_mcp.confine(str(tmp_path), "out/passwd")


def test_result_text_is_json_safe():
    # The reply goes back inside a JSON-RPC body; a clipped run must still serialise.
    json.dumps(sandbox_mcp._clip("x" * 10_000))


def test_a_call_on_the_wrong_machine_is_replayed_to_the_conversations_home(client, monkeypatch):
    # chat pins none of its sandbox calls, so the server sends each conversation to one machine.
    import home_machine
    ids = ("m-aaaa", "m-bbbb")
    home = home_machine.home_for("conv-1", ids)
    monkeypatch.setattr(home_machine, "machine_ids", lambda *a, **k: ids)
    monkeypatch.setattr(app, "FLY_MACHINE_ID", next(m for m in ids if m != home))
    r = client.post("/mcp/", headers=HEADERS, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    assert r.status_code == 204
    assert r.headers["fly-replay"] == f"prefer_instance={home}"
    monkeypatch.setattr(app, "FLY_MACHINE_ID", home)
    r = client.post("/mcp/", headers=HEADERS, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    assert r.status_code == 200


def test_a_run_waiting_on_a_full_host_sends_the_wait_as_progress_before_its_result():
    """Connect tells the tool it is waiting for a slot; chat hears that as MCP progress on the same call,
    ahead of the result, which is what lets its live line say so while the call is still pending."""
    from sandbox_backend import SANDBOX_WAIT_TEXT, ExecResult, Handle

    class Waiting:
        name = "fake"

        def connect(self, principal, conversation, tier, *, on_wait=None, cancelled=None, tool=None):
            on_wait(SANDBOX_WAIT_TEXT)
            return Handle(key="k", tier=tier)

        def list(self, h, limit):
            return []

        def exec(self, h, argv, timeout, *, stdin=None):
            return ExecResult("42\n", "", 0, 3)

    server = sandbox_mcp.build_sandbox_server(backend=Waiting(), sandbox_on=lambda: True,
                                              principal_for=lambda _a, _s: "alice", log_event=lambda *_a, **_k: None,
                                              idle_secs=14400)

    @contextlib.asynccontextmanager
    async def lifespan(_):
        async with server.session_manager.run():
            yield
    with TestClient(Starlette(routes=[Mount("/mcp", sandbox_mcp.sandbox_http_app(server))], lifespan=lifespan)) as tc:
        r = tc.post("/mcp/", headers=HEADERS, json={
            "jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": {"name": "run_code", "arguments": {"code": "print(42)"}, "_meta": {"progressToken": "p-1"}},
        })
    assert r.status_code == 200, r.text
    msgs = messages(r)
    progress = [m for m in msgs if m.get("method") == "notifications/progress"]
    assert [(p["params"]["progressToken"], p["params"]["message"]) for p in progress] == [("p-1", SANDBOX_WAIT_TEXT)]
    result = rpc(r)
    assert msgs.index(progress[0]) < msgs.index(result)
    assert result["result"]["isError"] is False and "42" in result["result"]["content"][0]["text"]


@pytest.mark.parametrize(("asked", "got"), [
    (None, 7.0), ("", 7.0), ("3", 3.0), ("120", 120.0), ("900", 120.0), ("inf", 120.0),
    ("0", 7.0), ("-5", 7.0), ("nan", 7.0), ("soon", 7.0),
])
def test_a_caller_names_the_command_timeout_and_asking_above_the_maximum_gets_the_maximum(asked, got, monkeypatch):
    monkeypatch.setattr(sandbox_mcp, "RUN_TIMEOUT_SECS", 7.0)
    monkeypatch.setattr(sandbox_mcp, "RUN_TIMEOUT_MAX_SECS", 120.0)
    assert sandbox_mcp.run_timeout(asked) == got


@pytest.mark.parametrize(("header", "want"), [(None, 7.0), ("120", 120.0), ("600", 120.0)])
def test_run_command_runs_with_the_timeout_its_caller_named(header, want, monkeypatch):
    from sandbox_backend import ExecResult, Handle

    monkeypatch.setattr(sandbox_mcp, "RUN_TIMEOUT_SECS", 7.0)
    monkeypatch.setattr(sandbox_mcp, "RUN_TIMEOUT_MAX_SECS", 120.0)
    seen: list[float] = []

    class Recording:
        name = "fake"

        def connect(self, principal, conversation, tier, *, on_wait=None, cancelled=None, tool=None):
            return Handle(key="k", tier=tier)

        def list(self, h, limit):
            return []

        def exec(self, h, argv, timeout, *, stdin=None):
            seen.append(timeout)
            return ExecResult("", "", 0, 1)

    server = sandbox_mcp.build_sandbox_server(backend=Recording(), sandbox_on=lambda: True,
                                              principal_for=lambda _a, _s: "alice", log_event=lambda *_a, **_k: None,
                                              idle_secs=14400)

    @contextlib.asynccontextmanager
    async def lifespan(_):
        async with server.session_manager.run():
            yield
    headers = HEADERS if header is None else {**HEADERS, "x-agent-sandbox-timeout": header}
    with TestClient(Starlette(routes=[Mount("/mcp", sandbox_mcp.sandbox_http_app(server))], lifespan=lifespan)) as tc:
        is_error, _text = call(tc, "run_command", {"command": "sleep 60"}, headers=headers)
    assert not is_error
    assert seen == [want]


@pytest.mark.parametrize(("backend_name", "hinted"), [("e2b", True), ("docker", True), ("bwrap", False)])
def test_a_stopped_command_tells_the_model_to_background_a_long_job_where_one_outlives_its_call(backend_name, hinted):
    from sandbox_backend import ExecResult, Handle

    class TimingOut:
        name = backend_name

        def connect(self, principal, conversation, tier, *, on_wait=None, cancelled=None, tool=None):
            return Handle(key="k", tier=tier)

        def list(self, h, limit):
            return []

        def exec(self, h, argv, timeout, *, stdin=None):
            return ExecResult("half done", "", -1, 7000, timed_out=True)

    server = sandbox_mcp.build_sandbox_server(backend=TimingOut(), sandbox_on=lambda: True,
                                              principal_for=lambda _a, _s: "alice", log_event=lambda *_a, **_k: None,
                                              idle_secs=14400)

    @contextlib.asynccontextmanager
    async def lifespan(_):
        async with server.session_manager.run():
            yield
    with TestClient(Starlette(routes=[Mount("/mcp", sandbox_mcp.sandbox_http_app(server))], lifespan=lifespan)) as tc:
        _is_error, text = call(tc, "run_command", {"command": "make all"}, headers=HEADERS)
    assert text.startswith("Stopped after ")
    assert "half done" in text
    assert ("`your-command > job.log 2>&1 &`, then read job.log on a later call" in text) is hinted


def test_the_model_is_told_how_long_its_files_really_last_on_each_backend():
    """Every backend loses the workspace after the idle sweep's limit; only docker's also goes with its host."""
    assert sandbox_mcp.files_lifetime(14400, "e2b") == "Files you write stay until this conversation has gone 4 hours unused."
    assert sandbox_mcp.files_lifetime(3600, "bwrap") == "Files you write stay until this conversation has gone 1 hour unused."
    assert sandbox_mcp.files_lifetime(14400, "docker") == (
        "Files you write stay until this conversation has gone 4 hours unused, or the machine running the sandbox restarts "
        "or needs the room for another conversation.")
    assert "rest of the conversation" not in sandbox_mcp.files_lifetime(600, "docker")


@needs_bwrap
def test_put_file_places_binary_bytes_the_code_reads_back_unchanged(client):
    """An attachment is bytes, not text: a spreadsheet's zip header and a NUL survive the trip."""
    import base64
    data = b"PK\x03\x04\x00\xff\xfe" + bytes(range(256))
    is_error, text = call(client, "put_file", {"path": "attachments/sheet.xlsx",
                                               "content_base64": base64.b64encode(data).decode()})
    assert not is_error and f"({len(data)} bytes)" in text
    _, out = call(client, "run_code", {"code": "import hashlib\nprint(hashlib.sha256(open('attachments/sheet.xlsx','rb').read()).hexdigest())"})
    import hashlib
    assert hashlib.sha256(data).hexdigest() in out


def test_put_file_refuses_content_over_the_attachment_cap(client, monkeypatch):
    import base64
    monkeypatch.setattr(sandbox_mcp, "PUT_MAX_BYTES", 10)
    made = []
    monkeypatch.setattr(app.SANDBOX_BACKEND, "connect", lambda *a, **k: made.append(a))
    is_error, text = call(client, "put_file", {"path": "big.bin", "content_base64": base64.b64encode(b"x" * 11).decode()})
    assert is_error and "10-byte limit" in text
    assert made == [], "an oversized put started a sandbox"


def test_put_file_refuses_content_that_is_not_base64(client):
    is_error, text = call(client, "put_file", {"path": "a.bin", "content_base64": "not base64!"})
    assert is_error and "not valid base64" in text


def test_put_file_refuses_a_path_outside_the_workspace(client):
    is_error, text = call(client, "put_file", {"path": "../../etc/evil", "content_base64": "eA=="})
    assert is_error and "outside the workspace" in text


@needs_bwrap
def test_put_file_takes_a_file_past_the_sdks_default_4_mib_request_body(client):
    """An attachment up to the put cap fits one call: 5 MB is 6.7 MB of base64, over the SDK's 4 MiB default."""
    import base64
    import hashlib
    data = bytes(range(256)) * (5_000_000 // 256)
    is_error, text = call(client, "put_file", {"path": "attachments/big.bin",
                                               "content_base64": base64.b64encode(data).decode()})
    assert not is_error, text
    _, out = call(client, "run_code", {"code": "import hashlib\nprint(hashlib.sha256(open('attachments/big.bin','rb').read()).hexdigest())"})
    assert hashlib.sha256(data).hexdigest() in out


def test_a_run_stopped_for_its_output_tells_the_model_the_output_was_cut(monkeypatch, client):
    def cut(self, h, argv, timeout, *, stdin=None):
        return sandbox_mcp.sandbox_backend.ExecResult("y\n" * 500_000, "", None, 12, cut=True)
    monkeypatch.setattr(sandbox_mcp.sandbox_backend.BwrapBackend, "exec", cut)
    is_error, text = call(client, "run_command", {"command": "yes"})
    assert not is_error and text.startswith("Stopped before it finished: it printed more than the sandbox's output limit")
    assert "send the output to a file" in text and "more characters cut" in text and len(text) < 7_000


def ran(stdout, stderr=""):
    return lambda self, h, argv, timeout, *, stdin=None: sandbox_mcp.sandbox_backend.ExecResult(stdout, stderr, 0, 12)


def test_a_long_runs_reply_holds_the_first_and_last_line_of_each_stream_and_the_true_number_left_out(monkeypatch, client):
    stdout = "".join(f"row {i}: ok\n" for i in range(20_000)) + "ERROR: checksum abcd1234 does not match\n"
    stderr = "".join(f"row {i}: slow disk\n" for i in range(20_000)) + "gave up\n"
    monkeypatch.setattr(sandbox_mcp.sandbox_backend.BwrapBackend, "exec", ran(stdout, stderr))
    is_error, text = call(client, "run_code", {"code": "print()"})
    assert not is_error
    out, err = text.split("stdout:\n")[1].split("\nstderr:\n")
    for stream, shown, last in ((stdout, out, "ERROR: checksum abcd1234 does not match"), (stderr, err, "gave up")):
        start, missing, end = re.split(r"\n… \[(\d+) more characters cut here; the end of the output follows\]\n", shown)
        assert stream.startswith(start) and start.startswith("row 0:")
        assert end.rstrip("\n").splitlines()[-1] == last and stream.rstrip("\n").endswith(end.rstrip("\n"))
        assert len(start) + int(missing) + len(end) == len(stream)
    assert "ERROR: checksum abcd1234 does not match" in text[:sandbox_mcp.REPLY_MAX_CHARS]


@pytest.mark.parametrize("letter", ["x", "é", "🙂"])
def test_the_largest_run_reply_is_within_what_chat_keeps(letter):
    # Chat counts as JavaScript does: UTF-16 units, so an emoji is two. serversKit.resultCut.spec.ts holds the other half.
    for keep_end in (True, False):
        for stderr in ("", letter * 50_000):
            reply = sandbox_mcp._run_reply("exit code 1 (120000 ms)", letter * 50_000, stderr,
                                           ["new files: " + ", ".join([letter * 200] * 20), letter * 5_000], keep_end=keep_end)
            assert len(reply.encode("utf-16-le")) // 2 <= sandbox_mcp.REPLY_MAX_CHARS
            assert "�" not in reply


def test_a_short_run_is_answered_whole():
    assert sandbox_mcp._run_reply("exit code 0 (12 ms)", "hello\n", "", ["new files: a.txt (5 bytes)"]) == (
        "exit code 0 (12 ms)\nstdout:\nhello\n\nnew files: a.txt (5 bytes)")


def test_a_workbook_that_unpacks_past_the_limit_is_refused_before_it_is_opened():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z, z.open("xl/worksheets/sheet1.xml", "w") as f:
        for _ in range(51):
            f.write(b"0" * 1_000_000)
    assert len(buf.getvalue()) < sandbox_mcp.WRITE_MAX_BYTES
    with pytest.raises(sandbox_mcp.SandboxRefused, match="unpacks to more than 50 MB"):
        sandbox_mcp.table_from_bytes("t.xlsx", buf.getvalue())


def test_a_small_workbook_naming_only_its_far_corner_is_refused_at_the_cell_limit():
    book = openpyxl.Workbook()
    book.worksheets[0]["A1"] = "Item"
    book.worksheets[0]["XFD1048576"] = 1
    buf = io.BytesIO()
    book.save(buf)
    assert len(buf.getvalue()) < 10_000
    with pytest.raises(sandbox_mcp.SandboxRefused, match="more than 2,000,000 cells"):
        sandbox_mcp.table_from_bytes("t.xlsx", buf.getvalue())


@pytest.mark.parametrize(("part", "bomb"), [
    ("xl/styles.xml", lambda x: x.replace(b"</cellXfs>", b"<xf/>" * 9_000_000 + b"</cellXfs>")),
    ("xl/worksheets/sheet1.xml", lambda x: x.replace(b"</sheetData>", b"</sheetData>" + b"<a/>" * 11_000_000)),
    ("xl/workbook.xml", lambda x: x.replace(b"<workbook ", b"<workbook " + b" ".join(
        b'a%d="1"' % i for i in range(3_000_000)) + b" ")),
])
def test_a_small_workbook_that_is_costly_in_any_part_is_refused_within_its_own_process_limits(part, bomb):
    book = openpyxl.Workbook()
    book.worksheets[0].append(["Item", "Net"])
    book.worksheets[0].append(["Rent", 1])
    plain, buf = io.BytesIO(), io.BytesIO()
    book.save(plain)
    with zipfile.ZipFile(plain) as src, zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as out:
        for name in src.namelist():
            body = src.read(name)
            made = bomb(body) if name == part else body
            assert name != part or len(made) > len(body)
            out.writestr(name, made)
    before = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    started = time.monotonic()
    with pytest.raises(sandbox_mcp.SandboxRefused, match="could not be read as a table"):
        sandbox_mcp.table_from_bytes("t.xlsx", buf.getvalue())
    assert time.monotonic() - started < sandbox_mcp.XLSX_READ_SECS
    assert resource.getrusage(resource.RUSAGE_SELF).ru_maxrss - before < 50_000, "KB the service itself grew by"


def test_a_large_plain_table_still_reads():
    book = openpyxl.Workbook(write_only=True)
    sheet = book.create_sheet()
    sheet.append([f"Column {i}" for i in range(20)])
    for r in range(10_000):
        sheet.append([f"row {r}", *range(r, r + 19)])
    buf = io.BytesIO()
    book.save(buf)
    header, rows = sandbox_mcp.table_from_bytes("t.xlsx", buf.getvalue())
    assert len(header) == 20 and len(rows) == 10_000 and rows[-1][:2] == ["row 9999", 9999]
