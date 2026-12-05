"""Tests that read deployment config this snapshot does not include.

They check the production config checker and the sandbox-pool alert, which read operations scripts that
are not published here.
"""

LEFT_OUT = {
    "api/test_isolation_config.py::test_prodcheck_requires_the_bwrap_profile_only_where_bwrap_runs",
    "api/test_sandbox_pool_alert.py::test_a_host_at_four_fifths_of_its_capacity_for_several_readings_posts_the_near_full_alert",
    "api/test_sandbox_pool_alert.py::test_a_quiet_dataset_posts_neither_sandbox_alert",
    "api/test_sandbox_pool_alert.py::test_a_single_passing_reading_at_four_fifths_does_not_post_the_near_full_alert",
    "api/test_sandbox_pool_alert.py::test_refused_creates_post_the_host_refusing_alert_without_any_capacity_setting",
}


def pytest_collection_modifyitems(config, items):
    kept = [item for item in items if item.nodeid not in LEFT_OUT]
    left_out = [item for item in items if item.nodeid in LEFT_OUT]
    if left_out:
        config.hook.pytest_deselected(items=left_out)
        items[:] = kept
