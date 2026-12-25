# Cases for secret-flows.yml, run by `semgrep --test` before the scan: a rule that stops matching them fails there.
import logging
import os

from fastapi import HTTPException

logger = logging.getLogger(__name__)
AXIOM_TOKEN = os.environ.get("AXIOM_TOKEN", "")


def leaks_module_constant():
    # ruleid: py-env-secret-to-log-error-or-response
    logger.info("token %s", AXIOM_TOKEN)


def leaks(settings):
    token = os.environ["HF_TOKEN"]
    # ruleid: py-env-secret-to-log-error-or-response
    logger.info("using %s", token)
    # ruleid: py-env-secret-to-log-error-or-response
    raise HTTPException(500, detail=f"bad key {settings.openai_api_key}")


def fine(g, client):
    token = os.getenv("HF_TOKEN")
    # ok: py-env-secret-to-log-error-or-response
    logger.info("token set: %s", token is not None)
    r = client.get("https://example.org", headers={"authorization": token})
    # ok: py-env-secret-to-log-error-or-response
    logger.info("status %s", r.status_code)
    # ok: py-env-secret-to-log-error-or-response
    raise HTTPException(429, f"spend-cap reached ({g.max_tokens} tokens)")
