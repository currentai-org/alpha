#!/usr/bin/env python3
"""Seeds a throwaway Open WebUI with made-up people and conversations through its own API.

    seed.py MARKER           what check.sh needs: two people, their chats, a folder, a share and a note each
    seed.py MARKER --rich    also a third person, a branched chat, a pinned and tagged chat, an archived chat, an
                             uploaded file a message carries, and a memory, for the importer's scale run

Every piece of text it writes carries MARKER, and every person's email and name is made up here, so check.sh can
show none of them reaches counts.sh's output. Prints what it wrote, as counts, to stdout as JSON.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE = os.environ.get("OPEN_WEBUI_URL", "http://127.0.0.1:8080")
MARKER = sys.argv[1]
RICH = "--rich" in sys.argv[2:]


def call(method, path, body=None, token=None):
    req = urllib.request.Request(BASE + path, method=method, data=None if body is None else json.dumps(body).encode())
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b"null")


def upload(token, name, text):
    """Uploads a text file through Open WebUI's own route, without processing it into a knowledge collection."""
    boundary = uuid.uuid4().hex
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\n"
            f"Content-Type: text/plain\r\n\r\n{text}\r\n--{boundary}--\r\n").encode()
    req = urllib.request.Request(BASE + "/api/v1/files/?process=false", method="POST", data=body)
    req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")
    req.add_header("Authorization", "Bearer " + token)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def chat(title, turns):
    """An Open WebUI chat object: a linear history of `turns` user/assistant pairs, every text carrying MARKER."""
    msgs, prev, now = {}, None, int(time.time())
    for i in range(turns):
        for role in ("user", "assistant"):
            mid = str(uuid.uuid4())
            m = {"id": mid, "parentId": prev, "childrenIds": [], "role": role, "timestamp": now,
                 "content": f"{MARKER} {role} text {i}"}
            if role == "assistant":
                m["model"] = "seed-model"
            if prev:
                msgs[prev]["childrenIds"].append(mid)
            msgs[mid], prev = m, mid
    return {"title": f"{MARKER} {title}", "models": ["seed-model"], "timestamp": now * 1000,
            "history": {"messages": msgs, "currentId": prev}, "messages": list(msgs.values())}


def branched(title):
    """A chat whose one question has two answers (a regenerated reply), the second one current."""
    c = chat(title, 1)
    msgs = c["history"]["messages"]
    q = next(m for m in msgs.values() if m["role"] == "user")
    mid = str(uuid.uuid4())
    msgs[mid] = {"id": mid, "parentId": q["id"], "childrenIds": [], "role": "assistant", "model": "seed-model",
                 "timestamp": q["timestamp"], "content": f"{MARKER} assistant text regenerated"}
    q["childrenIds"].append(mid)
    c["history"]["currentId"] = mid
    c["messages"] = [q, msgs[mid]]
    return c


def carrying(title, f):
    """A one-turn chat whose question carries the uploaded file `f`, the way Open WebUI's composer attaches one."""
    c = chat(title, 1)
    q = next(m for m in c["history"]["messages"].values() if m["role"] == "user")
    q["files"] = [{"type": "file", "id": f["id"], "name": f["filename"], "file": f}]
    return c


wrote = {"people": 0, "chats": 0, "turns": 0, "folders": 0, "notes": 0, "shared": 0}
if RICH:
    wrote.update({"branched": 0, "pinned": 0, "tagged": 0, "archived": 0, "files": 0, "memories": 0, "memory_errors": 0})
people = [(f"{MARKER}-{n}@example.test", f"{MARKER} Person {n}") for n in (("a", "b", "c") if RICH else ("a", "b"))]
for i, (email, name) in enumerate(people):
    # The first sign-up becomes the admin; a later one is pending unless the admin activates it, so it signs up
    # through the admin's add-user route instead.
    if i == 0:
        token = call("POST", "/api/v1/auths/signup", {"name": name, "email": email, "password": MARKER + "-pw1!"})["token"]
        admin = token
    else:
        call("POST", "/api/v1/auths/add", {"name": name, "email": email, "password": MARKER + "-pw1!", "role": "user"}, admin)
        token = call("POST", "/api/v1/auths/signin", {"email": email, "password": MARKER + "-pw1!"})["token"]
    wrote["people"] += 1
    folder = call("POST", "/api/v1/folders/", {"name": f"{MARKER} folder"}, token)
    wrote["folders"] += 1
    for n, turns in ((1, 2), (2, 3)):
        c = call("POST", "/api/v1/chats/new", {"chat": chat(f"chat {n}", turns), "folder_id": folder["id"] if n == 1 else None}, token)
        wrote["chats"] += 1
        wrote["turns"] += turns
        if n == 2:
            call("POST", f"/api/v1/chats/{c['id']}/share", None, token)
            wrote["shared"] += 1
    call("POST", "/api/v1/notes/create", {"title": f"{MARKER} note", "data": {"content": {"md": f"{MARKER} note body"}}}, token)
    wrote["notes"] += 1
    if not RICH:
        continue
    pin = call("POST", "/api/v1/chats/new", {"chat": chat("pinned and tagged", 2), "folder_id": folder["id"]}, token)
    call("POST", f"/api/v1/chats/{pin['id']}/pin", None, token)
    call("POST", f"/api/v1/chats/{pin['id']}/tags", {"name": f"{MARKER}tag"}, token)
    wrote["chats"] += 1
    wrote["turns"] += 2
    wrote["pinned"] += 1
    wrote["tagged"] += 1
    old = call("POST", "/api/v1/chats/new", {"chat": branched("branched and archived")}, token)
    call("POST", f"/api/v1/chats/{old['id']}/archive", None, token)
    wrote["chats"] += 1
    wrote["branched"] += 1
    wrote["archived"] += 1
    f = upload(token, f"{MARKER}-notes.txt", f"{MARKER} a file body for the importer to read")
    call("POST", "/api/v1/chats/new", {"chat": carrying("carries a file", f)}, token)
    wrote["chats"] += 1
    wrote["turns"] += 1
    wrote["files"] += 1
    # Adding a memory embeds it; with no embedding model reachable the row is still written first, so an error
    # here is counted, not fatal. The scale run reads the memory table's own count.
    try:
        call("POST", "/api/v1/memories/add", {"content": f"{MARKER} a remembered fact"}, token)
        wrote["memories"] += 1
    except urllib.error.HTTPError:
        wrote["memory_errors"] += 1

print(json.dumps(wrote))
