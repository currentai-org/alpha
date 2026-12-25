"""Planted for one CI run: the secret check must refuse this file. Reverted in the next commit."""
import logging
import os

logger = logging.getLogger(__name__)


def planted() -> None:
    token = os.environ["HF_TOKEN"]
    logger.info("using %s", token)
