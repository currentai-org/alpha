# The app's env for stack.sh env: reads the keys file (web.keys) and the merged Doppler/ENV_FILE values as JSON,
# and prints KEY=value lines for the env secret. Exits non-zero naming any required key that is missing.
#
#   IMAGE=<digest ref> KEYS=[all] DB_MODE=<rds|external> FILES_MODE=<s3|external> python3 env-keys.py web.keys all.json
#
# deploy/aws/env-keys.test.sh checks it.
import json, os, re, sys
keys = [l.strip() for l in open(sys.argv[1]) if l.strip() and not l.startswith("#")]
have = json.load(open(sys.argv[2]))
if os.environ["KEYS"] == "all":
    # What this host sets itself (host-setup.sh.tftpl) or what only means something on another platform.
    # With database or files "external", the config's own database URL or file backend stands.
    parts = [r"PG_POOL_MAX|CUSTODIAL_KMS_ROLE_ARN|DOPPLER_.*|VERCEL.*|AWS_.*|ALPHA_IMAGE|ORIGIN"]
    if os.environ["DB_MODE"] == "rds":
        parts.append(r"DATABASE_URL|POSTGRES_.*")
    if os.environ["FILES_MODE"] == "s3":
        parts.append(r"CUSTODIAL_STORAGE_BACKEND|CUSTODIAL_S3_.*|CUSTODIAL_LOCAL_DIR")
    owned = re.compile("^(" + "|".join(parts) + ")$")
    dropped = sorted(k for k in have if owned.match(k))
    print("dropped (this host owns them): " + " ".join(dropped), file=sys.stderr)
    required = [k for k in keys if not k.endswith("?")]
    keys = required + sorted(k + "?" for k in have if not owned.match(k) and k not in required)
if os.environ["DB_MODE"] == "external":
    keys.append("DATABASE_URL")
# A hosted config (ALPHA_EDITION=hosted with DEPLOY_ENV preview or production) takes its models from the
# committed picker and ignores MODEL_ALLOWLIST (web/config/inference.ts, committedConfigEnv), so it need not
# carry one.
if have.get("ALPHA_EDITION", "").strip().lower() == "hosted" and have.get("DEPLOY_ENV", "").strip() in ("preview", "production"):
    keys = [k + "?" if k == "MODEL_ALLOWLIST" else k for k in keys]
missing = [k for k in keys if not k.endswith("?") and not have.get(k)]
if missing:
    sys.exit("missing: " + " ".join(missing))
lines = []
for k in keys:
    name = k.rstrip("?")
    v = have.get(name, "")
    if v:
        if "\n" in v:
            sys.exit(f"{name} holds a newline")
        lines.append(f"{name}={v}")
lines.append("ORIGIN=" + have["PUBLIC_ORIGIN"])
lines.append("ALPHA_IMAGE=" + os.environ["IMAGE"])
print("\n".join(lines))
