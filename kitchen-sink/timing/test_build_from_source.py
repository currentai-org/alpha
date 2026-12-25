"""python3 -m unittest discover kitchen-sink/timing"""
import base64
import contextlib
import io
import json
import os
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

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
        with self.assertRaises(t.NotBuilt) as caught:
            t.parse_steps([line(vertex("a", 1, 2, cached=True))])
        self.assertEqual(caught.exception.recorded, t.REASONS["cached"])

    def test_a_failed_step_gets_no_time(self):
        self.assertEqual(t.parse_steps([line(vertex("a", 1, 2, error="exit code: 100"))]), [])

    def test_the_reason_names_the_step_that_failed_and_not_one_it_stopped(self):
        said = {"vertex": "a", "data": base64.b64encode(b"fine\nE: no such package\n").decode()}
        lines = [line(vertex("b", 1, 2, error="context canceled")), line(vertex("a", 1, 2, error="exit"), logs=[said])]
        self.assertEqual(t.why_failed(lines), ("step", "step a\nfine\nE: no such package\nexit", ""))

    def test_a_blocked_download_is_told_apart_and_the_step_named_by_its_place(self):
        failed = {**vertex("a", 1, 2, error="proxyconnect tcp: dial tcp: lookup pxy7"), "name": "[base  4/13] RUN curl http://pxy7"}
        why, _, step = t.why_failed([line(failed)])
        self.assertEqual((why, step), ("network", "[base 4/13] RUN"))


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


class ProxyLogin(unittest.TestCase):
    """Nothing a tool says about the proxy may reach the results or the terminal."""

    ADDRESS = "http://someone:Zq7-hunter-Vx9@pxy7:3128"
    ENV = {"HTTPS_PROXY": ADDRESS, "NO_PROXY": "db.internal,.corp.example,10.0.0.0/8"}
    # Any run of four characters of the password is a leak, so a cut one counts.
    PIECES = ["Zq7-hunter-Vx9"[i:i + 4] for i in range(11)] + ["someone", "pxy7", "db.internal", "corp.example"]

    def assert_clean(self, text):
        for piece in self.PIECES:
            self.assertNotIn(piece, text)

    def run_with_docker(self, script):
        """The results files and the terminal output of a whole run against a stand-in for docker."""
        with tempfile.TemporaryDirectory() as d:
            tmp = pathlib.Path(d)
            (tmp / "docker").write_text("#!/bin/sh\n" + script)
            (tmp / "docker").chmod(0o755)
            machine = dict.fromkeys(("cpu_model", "docker_cpus", "docker_memory_gib", "arch", "os", "kernel", "docker", "buildx"), "x")
            said = io.StringIO()
            with mock.patch.dict(os.environ, {**self.ENV, "PATH": f"{tmp}:{os.environ['PATH']}"}), \
                    mock.patch.object(t, "machine", lambda: machine), \
                    mock.patch.object(t, "download_speed", mock.Mock(side_effect=OSError(f"lookup pxy7 for {self.ADDRESS}"))), \
                    mock.patch.object(sys, "argv", ["x", "--only", "agents.sandbox", "--out", f"{tmp}/out"]), \
                    contextlib.redirect_stderr(said):
                self.assertEqual(t.main(), 1)
            return (tmp / "out.json").read_text() + (tmp / "out.md").read_text(), said.getvalue()

    def test_a_builder_that_cannot_be_made_is_recorded_as_a_fixed_reason_only(self):
        results, terminal = self.run_with_docker('echo "proxyconnect tcp: dial tcp: lookup pxy7: no such host" >&2; exit 1\n')
        self.assertIn(t.REASONS["builder"], results)
        self.assertNotIn("proxyconnect", results)
        self.assertIn("proxyconnect", terminal)
        self.assert_clean(results + terminal)

    def test_docker_repeating_its_arguments_reaches_neither(self):
        self.assert_clean("".join(self.run_with_docker('echo "bad option $*" >&2; exit 1\n')))

    def test_a_long_error_cut_anywhere_in_the_address_leaves_no_piece_of_it(self):
        # The terminal shows the last 4000 characters. Slide the address across that edge, and across the end.
        for after in range(3940, 4010, 3):
            script = f'printf "%s%s%0{after}d" "{"x" * 50}" "{self.ADDRESS}" 0 >&2; exit 1\n'
            self.assert_clean("".join(self.run_with_docker(script)))
        self.assert_clean("".join(self.run_with_docker(f'printf "%05000d%s" 0 "{self.ADDRESS}" >&2; exit 1\n')))

    def test_a_failed_step_records_its_place_and_not_what_it_said(self):
        said = {"vertex": "a", "data": base64.b64encode(("y" * 150 + self.ADDRESS + "y" * 150 + " error").encode()).decode()}
        failed = {**vertex("a", 1, 2, error=f"exit {self.ADDRESS}"), "name": f"[base 4/13] RUN {'z' * 90}{self.ADDRESS}"}
        log = line(failed, logs=[said])
        script = f"""case "$*" in
            *"buildx build"*) cat >&2 <<'LOG'
{log}
LOG
            exit 1;;
            *inspect*) echo "BuildKit version: v0";;
        esac
"""
        results, terminal = self.run_with_docker(script)
        self.assertIn("a step failed: `[base 4/13] RUN`", results)
        self.assertNotIn("yyy", results)
        self.assert_clean(results + terminal)

    def test_the_proxys_bare_host_and_each_no_proxy_entry_are_removed_as_words(self):
        with mock.patch.dict(os.environ, self.ENV):
            self.assert_clean(t.redact("lookup pxy7 on db.internal, x.corp.example"))
            self.assertEqual(t.redact("pxy70 stays"), "pxy70 stays")

    def test_a_password_is_removed_as_written_and_decoded(self):
        with mock.patch.dict(os.environ, {"HTTPS_PROXY": "http://u:p%40ss-w0rd@h:1"}):
            text = json.dumps(t.redact({"a": ["login p@ss-w0rd refused", "p%40ss-w0rd"]}))
        self.assertNotIn("ss-w0rd", text)

    def test_a_login_in_any_other_address_is_removed(self):
        self.assertEqual(t.redact("from https://me:pw@host/x"), "from https://[login]@host/x")


class Skipped(unittest.TestCase):
    def test_a_missing_recipe_is_reported_whatever_the_reason_given(self):
        for image in ("search.searxng", "knowledge.kiwix"):
            self.assertTrue(t.why_skipped(t.IMAGES[image], "no network").startswith("No recipe yet"))
        self.assertIn("never run", t.why_skipped(t.IMAGES["speech.asr"], "no network"))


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
