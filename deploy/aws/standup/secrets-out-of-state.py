#!/usr/bin/env python3
"""Fails when an OpenTofu plan or configuration would put a secret in state.

    tofu show -json <plan>  | secrets-out-of-state.py plan     # step8-currentbot.sh runs this before every apply
    tofu show -json -config | secrets-out-of-state.py config   # CI runs this on the root, with no credentials

A secret is an aws_ssm_parameter of type SecureString, or any parameter or variable whose name says token, secret,
key or password. It fails (exit 1) on:
  - a secret parameter whose value, or insecure_value, will be in state after the apply. Keep secret parameters out
    of OpenTofu (Currentbot's root does: release.sh writes them), or write them through value_wo, the write-only
    argument, which no plan or state holds.
  - a variable named like a secret that is not ephemeral (a non-ephemeral variable's value is saved in the plan).
In plan mode it also fails when the apply would drop or narrow a statement of an IAM role's inline policy
(aws_iam_role_policy) as it stands now: every action and resource each current statement allows, under its effect and
condition, must still be allowed by some statement after the apply. A plan refreshes first, so a statement added by
hand is in "now", and an apply that would silently remove it stops here.
The placeholders "unset" and "placeholder" are not secrets. It prints names and booleans only, never a value.

A stack moving to value_wo holds each old value in state until the apply that first writes it through value_wo; such
a plan shows the old value as the planned one, because the provider drops it only after the write. That case passes
with a NOTE: the apply clears it.
"""

import fnmatch
import json
import re
import sys

SECRET_NAME = re.compile(r"token|secret|key|password", re.I)
PLACEHOLDERS = {None, "", "unset", "placeholder"}
NOT_SECRET_TYPES = {"number", "bool"}


def say(kind, msg):
    print(f"{kind} {msg}")


def is_secret_param(attrs):
    return attrs.get("type") == "SecureString" or bool(SECRET_NAME.search(attrs.get("name") or ""))


def check_variables(variables, failures):
    for name, v in sorted((variables or {}).items()):
        if not SECRET_NAME.search(name):
            continue
        typ = v.get("type")
        if v.get("ephemeral"):
            say("ok", f"variable {name} is ephemeral")
        elif isinstance(typ, str) and typ in NOT_SECRET_TYPES:
            say("ok", f"variable {name} is a {typ}, not a secret")
        else:
            failures.append(f"variable {name} is named like a secret and is not ephemeral: its value would be saved in the plan")


def check_plan(plan):
    failures = []
    check_variables(plan.get("configuration", {}).get("root_module", {}).get("variables"), failures)
    declared = plan.get("configuration", {}).get("root_module", {}).get("variables", {})
    for name in sorted(plan.get("variables") or {}):
        if SECRET_NAME.search(name) and not declared.get(name, {}).get("ephemeral"):
            if (plan["variables"][name] or {}).get("value") not in PLACEHOLDERS:
                failures.append(f"the plan holds a value for variable {name}")
    checked = 0
    for rc in plan.get("resource_changes") or []:
        if rc.get("type") != "aws_ssm_parameter" or rc.get("mode") != "managed":
            continue
        change = rc.get("change") or {}
        after = change.get("after")
        if after is None:  # a delete
            continue
        if not is_secret_param(after):
            say("ok", f"{rc['address']} is a plain parameter, not named like a secret")
            continue
        checked += 1
        before = change.get("before") or {}
        writes = after.get("value_wo_version") is not None and (
            "create" in change.get("actions", []) or before.get("value_wo_version") != after.get("value_wo_version"))
        for attr in ("value", "insecure_value"):
            if after.get(attr) in PLACEHOLDERS:
                continue
            if attr == "value" and writes and "create" not in change.get("actions", []):
                say("NOTE", f"{rc['address']}: state holds a value now; this apply writes it through value_wo and clears it")
            else:
                failures.append(f"{rc['address']}: {attr} would be in state (keep the parameter out of OpenTofu, or write it through value_wo)")
        if after.get("value") in PLACEHOLDERS and after.get("insecure_value") in PLACEHOLDERS:
            say("ok", f"{rc['address']}: no value in state")
    for res in ((plan.get("prior_state") or {}).get("values") or {}).get("root_module", {}).get("resources", []):
        a = res.get("values") or {}
        if res.get("type") == "aws_ssm_parameter" and is_secret_param(a) and a.get("value") not in PLACEHOLDERS:
            say("NOTE", f"{res['address']}: the current state holds a value (true)")
    say("checked", f"{checked} secret parameter(s)")
    check_policies_kept(plan, failures)
    return failures


def as_list(v):
    return v if isinstance(v, list) else [] if v is None else [v]


def statements(doc):
    if isinstance(doc, str):
        doc = json.loads(doc)
    return [st for st in as_list((doc or {}).get("Statement"))]


def grants(st):
    """(effect, condition, principal, NotAction/NotResource, action, resource) for each pair a statement covers."""
    key = (st.get("Effect"), json.dumps(st.get("Condition"), sort_keys=True), json.dumps(st.get("Principal"), sort_keys=True),
           json.dumps([st.get("NotAction"), st.get("NotResource")], sort_keys=True))
    return [(key, a, r) for a in as_list(st.get("Action")) or [None] for r in as_list(st.get("Resource")) or [None]]


def covered(grant, after):
    key, a, r = grant
    for st in after:
        for k2, a2, r2 in grants(st):
            if k2 != key:
                continue
            if (a == a2 or (a and a2 and fnmatch.fnmatchcase(a.lower(), a2.lower()))) and \
               (r == r2 or (r and r2 and fnmatch.fnmatchcase(r, r2))):
                return True
    return False


def check_policies_kept(plan, failures):
    for rc in plan.get("resource_changes") or []:
        if rc.get("type") != "aws_iam_role_policy" or rc.get("mode") != "managed":
            continue
        change = rc.get("change") or {}
        before = (change.get("before") or {}).get("policy")
        if not before:
            continue  # a new policy narrows nothing
        if (change.get("after_unknown") or {}).get("policy"):
            failures.append(f"{rc['address']}: its new policy is unknown until apply, so dropping a statement cannot be ruled out")
            continue
        after = statements((change.get("after") or {}).get("policy")) if change.get("after") else []
        lost = 0
        for i, st in enumerate(statements(before)):
            missing = [g for g in grants(st) if not covered(g, after)]
            if missing:
                lost += 1
                name = st.get("Sid") or f"statement {i + 1}"
                what = sorted({f"{a} on {r}" for _, a, r in missing})
                failures.append(f"{rc['address']}: the apply drops or narrows {name}: {len(what)} grant(s) lost, e.g. {what[0]}")
        if not lost:
            say("ok", f"{rc['address']}: every current statement is kept")


def check_config(cfg):
    failures = []
    mod = cfg.get("root_module", cfg)
    check_variables(mod.get("variables"), failures)
    for r in mod.get("resources") or []:
        if r.get("type") != "aws_ssm_parameter" or r.get("mode") != "managed":
            continue
        ex = r.get("expressions") or {}
        typ = (ex.get("type") or {}).get("constant_value")
        name = (ex.get("name") or {}).get("constant_value") or ""
        secret = typ == "SecureString" or bool(SECRET_NAME.search(name))
        for attr in ("value", "insecure_value"):
            if attr not in ex:
                continue
            if secret:
                failures.append(f"{r['address']} sets {attr}, which state holds; keep the parameter out of OpenTofu, or write it through value_wo")
            else:
                say("ok", f"{r['address']} is a plain parameter, not named like a secret")
        if "value_wo" in ex:
            say("ok", f"{r['address']}: value_wo")
    return failures


def main():
    if len(sys.argv) not in (2, 3) or sys.argv[1] not in ("plan", "config"):
        print(__doc__, file=sys.stderr)
        return 2
    src = sys.stdin if len(sys.argv) == 2 or sys.argv[2] == "-" else open(sys.argv[2])
    doc = json.load(src)
    failures = check_plan(doc) if sys.argv[1] == "plan" else check_config(doc)
    for f in failures:
        say("FAIL", f)
    print("PASS no secret reaches state" + (", and no policy statement is dropped or narrowed" if sys.argv[1] == "plan" else "")
          if not failures else f"FAIL {len(failures)} finding(s); nothing was applied")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
