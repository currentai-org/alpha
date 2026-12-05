"""Tests that read deployment config this snapshot does not include.

It checks the production config checker, which reads an operations script that is not published here.
"""

LEFT_OUT = {
    "api/test_isolation_config.py::test_prodcheck_requires_the_bwrap_profile_only_where_bwrap_runs",
}


def pytest_collection_modifyitems(config, items):
    kept = [item for item in items if item.nodeid not in LEFT_OUT]
    left_out = [item for item in items if item.nodeid in LEFT_OUT]
    if left_out:
        config.hook.pytest_deselected(items=left_out)
        items[:] = kept
