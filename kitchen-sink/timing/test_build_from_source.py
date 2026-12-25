"""python3 -m unittest discover kitchen-sink/timing"""
import base64
import json
import pathlib
import tempfile
import unittest

import build_from_source as t


def line(*vertexes, logs=()):
    return json.dumps({"vertexes": list(vertexes), "logs": list(logs)})


def vertex(digest, start=None, end=None, **more):
    v = {"digest": digest, "name": f"step {digest}", **more}
    if start is not None:
        v["started"] = f"2026-12-25T05:00:{start:012.9f}Z"
    if end is not None:
        v["completed"] = f"2026-12-25T05:00:{end:012.9f}Z"
    return v


class Steps(unittest.TestCase):
    def test_overlapping_steps_keep_their_own_time_and_start(self):
        lines = [line(vertex("b", 1.5)), line(vertex("a", 1, 3)), line(vertex("b", 1.5, 5.25)), "not json"]
        self.assertEqual(
            t.parse_steps(lines),
            [{"name": "step a", "start": 0.0, "seconds": 2.0}, {"name": "step b", "start": 0.5, "seconds": 3.75}],
        )

    def test_a_cached_step_voids_the_measurement(self):
        with self.assertRaisesRegex(RuntimeError, "cache"):
            t.parse_steps([line(vertex("a", 1, 2, cached=True))])

    def test_a_failed_step_gets_no_time(self):
        self.assertEqual(t.parse_steps([line(vertex("a", 1, 2, error="exit code: 100"))]), [])

    def test_the_reason_names_the_step_that_failed_and_not_one_it_stopped(self):
        said = {"vertex": "a", "data": base64.b64encode(b"fine\nE: no such package\n").decode()}
        lines = [line(vertex("b", 1, 2, error="context canceled")), line(vertex("a", 1, 2, error="exit"), logs=[said])]
        self.assertEqual(t.why_failed(lines), "step `step a` failed: E: no such package")


class Proxy(unittest.TestCase):
    def test_only_outside_stages_that_run_commands_are_changed(self):
        source = "FROM scratch AS meta\nFROM debian AS build\nRUN apt-get update\nFROM build AS more\nRUN true\nFROM distroless\nCOPY a b\n"
        with tempfile.TemporaryDirectory() as d:
            tmp = pathlib.Path(d)
            (tmp / "in").mkdir()
            (tmp / "in/Dockerfile").write_text(source)
            (tmp / "ca").write_text("cert")
            copy, _ = t.through_proxy(tmp / "in/Dockerfile", tmp / "ca", tmp)
            out = copy.read_text()
            self.assertEqual((tmp / "in/Dockerfile").read_text(), source)
        self.assertEqual(out.count("--from=proxyca"), 1)
        self.assertLess(out.index("AS build"), out.index("--from=proxyca"))
        self.assertLess(out.index("99proxyca"), out.index("RUN apt-get update"))


class Report(unittest.TestCase):
    def test_a_missing_image_is_named_and_leaves_no_total(self):
        run = {"seconds": 9.0, "image_bytes": 1, "steps": []}
        report = t.markdown({
            "date": "2026-12-25T00:00:00", "commit": "c" * 40, "dirty": False, "network": {}, "profile_seconds": None,
            "machine": dict.fromkeys(("cpu_model", "docker_cpus", "docker_memory_gib", "arch", "os", "kernel", "docker", "buildx"), "x"),
            "conditions": {"cache": "empty", "proxy": "none"},
            "images": [{"id": "one", "blocks": ["one"], "runs": [run]}, {"id": "two", "blocks": ["two"], "runs": [], "not_built": "host blocked"}],
        })
        self.assertIn("1 of the profile's 2 images were built", report)
        self.assertIn("no total for the profile", report)
        self.assertIn("| `two` | two | host blocked |", report)


if __name__ == "__main__":
    unittest.main()
