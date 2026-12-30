# sandbox service — local dev. Uses uv (fast, matches the house pattern). `make help` for targets.
# Runtime deps are listed in requirements.in and locked in requirements.txt, which the Dockerfile installs from.

VENV    := .venv
PY      := $(VENV)/bin/python
# Per-conversation scratch, off /tmp. On a dev box /tmp is often tmpfs, where a 256MB sandbox is 256MB of
# RAM the kernel can only push to swap. ~/.cache is real disk. In the container this is unset, by design.
SCRATCH ?= $(HOME)/.cache/sandbox/scratch

.PHONY: help venv lock lock-check test lint typecheck test-live run clean

help:
	@echo "venv       - create $(VENV) and install requirements-dev.txt (uv)"
	@echo "lock       - compile requirements.in and guest-libraries.in into their hashed locks (uv)"
	@echo "lock-check - fail when a lock doesn't match its list"
	@echo "test       - run offline unit tests with coverage (no model/docker needed)"
	@echo "lint       - ruff check the source"
	@echo "typecheck  - pyright over api/ (production code; see [tool.pyright] in pyproject.toml)"
	@echo "test-live  - list the live shell tests (smoke.sh, sandbox-test.sh: need bwrap)"
	@echo "run        - run the app role (uvicorn app:app) on :8731, scratch in $(SCRATCH)"
	@echo "clean      - remove $(VENV)"

# uv venvs have NO pip — always 'uv pip install', never the venv's pip (it silently no-ops).
# Dev venv pulls the test/lint toolchain too; the Docker image installs runtime-only (requirements.txt).
venv:
	@[ -d $(VENV) ] || uv venv $(VENV)
	uv pip install --python $(PY) -r requirements-dev.txt

# requirements.txt and guest-libraries.txt are compiled, never edited: change the .in file beside each, then this.
# A guest-libraries change also moves deploy/e2b-template.lock (scripts/e2b_template_lock.py --write).
lock:
	scripts/lock.sh

lock-check:
	scripts/lock.sh --check

test: venv
	$(PY) -m pytest --cov --cov-report=term-missing

# scripts/ is linted too, as CI does.
lint: venv
	$(PY) -m ruff check api scripts

# Scope, config and the reason it's pyright rather than ty or mypy all live in
# [tool.pyright] in pyproject.toml — this target is just the invocation. Needs the venv, and not only
# to run: pyright resolves fastapi/pydantic/mcp FROM it (venvPath/venv), and without them it reports
# every library's surface as unknown and then has nothing to say about the code using it.
# --warnings because pyright's default exit code ignores them, and a dead statement
# (reportUnusedExpression) is a warning at `standard` — see the same flag in ci.yml.
typecheck: venv
	$(PY) -m pyright --warnings

# Live tests are shell scripts that start the service locally; they are NOT run by `make test`.
test-live:
	@ls *.sh deploy/*.sh 2>/dev/null || true
	@echo "Run individually, e.g.:  ./smoke.sh   ./sandbox-test.sh"

run: venv
	@mkdir -p $(SCRATCH)
	cd api && AGENT_SANDBOX_BACKEND=bwrap AGENT_SCRATCH_ROOT=$(SCRATCH) ../$(PY) -m uvicorn app:app --host 0.0.0.0 --port 8731

clean:
	rm -rf $(VENV)
