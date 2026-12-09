#!/usr/bin/env python3
"""Seeds a throwaway Open WebUI with made-up people and conversations through its own API, for check.sh.

Every piece of text it writes carries MARKER, and every person's email and name is made up here, so check.sh can
show none of them reaches counts.sh's output. Prints what it wrote, as counts, to stdout as JSON.
"""
import json
import os
import sys
import time
import urllib.request
import uuid

BASE = os.environ.get("OPEN_WEBUI_URL", "http://127.0.0.1:8080")
MARKER = sys.argv[1]


def call(method, path, body=None, token=None):
    req = urllib.request.Request(BASE + path, method=method, data=None if body is None else json.dumps(body).encode())
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b"null")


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


wrote = {"people": 0, "chats": 0, "turns": 0, "folders": 0, "notes": 0, "shared": 0}
people = [(f"{MARKER}-{n}@example.test", f"{MARKER} Person {n}") for n in ("a", "b")]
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

print(json.dumps(wrote))
