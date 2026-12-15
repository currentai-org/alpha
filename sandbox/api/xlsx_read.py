"""Read one .xlsx as a plain table, in a process of its own.

sandbox_mcp.py runs this file with the workbook on stdin. The memory and CPU limits below are this process's own, so a
workbook that passes one is refused and the sandbox service carries on.

It prints one JSON object: {"rows", "extras"} or {"refused"}.
"""

import io
import json
import resource
import sys
import zipfile
from collections.abc import Iterator

import openpyxl

# An .xlsx is a zip, so its size on disk bounds neither what it unpacks to nor the cells openpyxl yields: a sheet
# naming only its last row and column gives every one before it. These two say which limit was passed; the process
# limits catch everything else.
MAX_UNPACKED_BYTES = 50_000_000
MAX_CELLS = 2_000_000
MAX_MEMORY_BYTES = 384_000_000
MAX_CPU_SECS = 20
MAX_REPLY_BYTES = 20_000_000


class TooBig(Exception):
    """A workbook past one of the limits."""


def first_sheet(data: bytes, *, data_only: bool) -> Iterator[tuple]:
    """The first worksheet's rows, refused once they hold more cells than the limit."""
    cells = 0
    sheet = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=data_only).worksheets[0]
    for row in sheet.iter_rows(values_only=True):
        cells += max(1, len(row))
        if cells > MAX_CELLS:
            raise TooBig(f"the workbook's first sheet has more than {MAX_CELLS:,} cells")
        yield row


def workbook_extras(data: bytes) -> list[str]:
    """What a workbook holds beyond one sheet of plain cells. openpyxl reads no chart back and a formula's value
    only from a cache it never writes itself, so these are found in the file, not through a load."""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        # The sizes the zip declares, which are also the most zipfile reads from each member.
        if sum(i.file_size for i in z.infolist()) > MAX_UNPACKED_BYTES:
            raise TooBig(f"the workbook unpacks to more than {MAX_UNPACKED_BYTES // 1_000_000} MB")
        names = z.namelist()
    extras = []
    if sum(n.startswith("xl/worksheets/sheet") or n.startswith("xl/chartsheets/sheet") for n in names) > 1:
        extras.append("more than one sheet")
    if any(n.startswith(("xl/charts/", "xl/media/", "xl/pivotTables/"))
           or (n.startswith("xl/drawings/") and not n.endswith(".vml")) for n in names):
        extras.append("charts or pictures")
    # A cell comment is an xl/comments part plus a .vml drawing under xl/drawings/; table_bytes writes neither back.
    if any(n.startswith("xl/comments") for n in names):
        extras.append("cell comments")
    if any(isinstance(v, str) and v.startswith("=") for r in first_sheet(data, data_only=False) for v in r):
        extras.append("formulas")
    return extras


def read(data: bytes) -> dict:
    extras = workbook_extras(data)
    if extras:
        return {"rows": [], "extras": extras}
    rows = [[v if v is None or isinstance(v, str | int | float | bool) else str(v) for v in r]
            for r in first_sheet(data, data_only=True) if any(v is not None and str(v).strip() for v in r)]
    return {"rows": rows, "extras": []}


def main() -> None:
    resource.setrlimit(resource.RLIMIT_AS, (MAX_MEMORY_BYTES, MAX_MEMORY_BYTES))
    resource.setrlimit(resource.RLIMIT_CPU, (MAX_CPU_SECS, MAX_CPU_SECS))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    try:
        reply = json.dumps(read(sys.stdin.buffer.read()))
        if len(reply) > MAX_REPLY_BYTES:
            raise TooBig(f"the table holds more than {MAX_REPLY_BYTES // 1_000_000} MB of text")
    except TooBig as e:
        reply = json.dumps({"refused": str(e)})
    except MemoryError:
        reply = json.dumps({"refused": "the workbook takes too much memory to open"})
    except Exception as e:  # noqa: BLE001 — any unreadable file is the same answer to the model
        reply = json.dumps({"refused": type(e).__name__})
    sys.stdout.write(reply)


if __name__ == "__main__":
    main()
