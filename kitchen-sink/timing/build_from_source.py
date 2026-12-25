#!/usr/bin/env python3
"""Times building the images of profiles/local-inference-demo.yaml from source, step by step.

    python3 kitchen-sink/timing/build_from_source.py --list
    python3 kitchen-sink/timing/build_from_source.py --out kitchen-sink/timing/results/my-machine
    python3 kitchen-sink/timing/build_from_source.py --only agents.sandbox --runs 3 --out ...
    python3 kitchen-sink/timing/build_from_source.py --only agents.sandbox --reason "why the rest is left out"

Writes <out>.json (everything measured) and <out>.md (the same, to read). An image that was not built is
named there with the reason, and gets no time.

Each run of each image gets a BuildKit builder of its own, made for it and removed afterwards, so the build
cache starts empty, base images included, and the cache you already have is neither used nor touched. A step
is one BuildKit vertex, timed by BuildKit. Steps can overlap, so they do not add up to the image's time, which
is the wall clock of the whole `docker buildx build`, loading the finished image into Docker included.

Needs Python 3.10, git and Docker with buildx. Behind a proxy that re-signs TLS, set HTTPS_PROXY and
pass --ca-bundle: see `through_proxy`.
"""
import argparse
import base64
import datetime
import json
import os
import pathlib
import platform
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import uuid

ROOT = pathlib.Path(__file__).resolve().parents[2]

# One entry per image, not per block: Shieldstral runs in llama.cpp's image. The versions are the ones
# selfhost/compose.yaml and deploy/compose.yaml pin. `commit` is the revision label on the published image,
# where the registry could be read. `untried` recipes were written without reading the upstream repository
# and have never run: expect to correct them. No `dockerfile` means nobody has worked out the recipe.
IMAGES = {
    "agents.sandbox": {
        "blocks": ["agents.sandbox"],
        "local": "sandbox",
        "dockerfile": "deploy/Dockerfile",
    },
    "inference.llama-cpp": {
        "blocks": ["inference.llama-cpp", "safety.shieldstral"],
        "git": "https://github.com/ggml-org/llama.cpp",
        "ref": "b13409",
        "dockerfile": ".devops/cpu.Dockerfile",
        "target": "server",
        "untried": True,
    },
    "agents.sandbox/sockguard": {
        "blocks": ["agents.sandbox"],
        "git": "https://github.com/CodesWhat/sockguard",
        "ref": "e864e62b38482b466a93795b17bccee020f28790",
        "dockerfile": "Dockerfile",
        "untried": True,
    },
    "search.searxng": {
        "blocks": ["search.searxng"],
        "git": "https://github.com/searxng/searxng",
        "ref": "cd6d28091c7c7bcaf13190e7b76da0661dabdb5a",
    },
    "knowledge.kiwix": {
        "blocks": ["knowledge.kiwix"],
        "git": "https://github.com/kiwix/kiwix-tools",
        "ref": "3.8.2",
    },
    "speech.tts": {
        "blocks": ["speech.tts"],
        "git": "https://github.com/remsky/Kokoro-FastAPI",
        "ref": "v0.10.0",
        "dockerfile": "docker/cpu/Dockerfile",
        "untried": True,
    },
    "speech.asr": {
        "blocks": ["speech.asr"],
        "git": "https://github.com/ahmetoner/whisper-asr-webservice",
        "ref": "1ccbc013ea2c1c1bbc3e1c53ac9e9aa905fdc802",
        "dockerfile": "Dockerfile",
        "untried": True,
    },
    # Alpha's own image, built as selfhost/compose.yaml builds it. The base stack always runs it and no block
    # owns it, so it is reported beside the profile's total, not in it.
    "base.alpha": {
        "blocks": [],
        "local": ".",
        "dockerfile": "web/Dockerfile",
        "args": {"APP_SURFACE": "chat"},
        "contexts": {"gitmeta": "."},
    },
}

NO_RECIPE = "No recipe yet: how upstream builds this image has not been worked out, so this script cannot build it on any machine"

# The only texts the results give for an image that was tried and not built. What the tools themselves said goes
# to the terminal and never into the results, which are published: an error can quote a proxy's address or login.
REASONS = {
    "builder": "an empty BuildKit builder could not be created",
    "not empty": "the new builder's cache was not empty",
    "source": "its source could not be fetched",
    "dockerfile": "the Dockerfile its recipe names is not in the source",
    "network": "a step could not download something it needs",
    "step": "a step failed",
    "build": "the build stopped outside any step",
    "cached": "a step came from a cache, so the time would not count",
    "docker": "a docker command failed",
}

# Fixed files, so two runs measure the same download.
SPEED_FILES = {
    "Docker Hub": ("library/python", "sha256:03d49e06b761277805c529646a538515c22d7b1e2240fc62b704b0e027a2ae2e"),
    "npm": "https://registry.npmjs.org/typescript/-/typescript-5.9.2.tgz",
}


class NotBuilt(RuntimeError):
    """An image that was not built: a key of REASONS for the results, and the tools' own words for the terminal."""

    def __init__(self, why, detail="", step="", steps=()):
        super().__init__(detail)
        self.recorded = REASONS[why] + (f": `{step}`" if step else "")
        self.steps = list(steps)


class CommandFailed(RuntimeError):
    pass


def run(*cmd):
    """The command's output. A failure holds what it printed, cleaned whole, never its arguments."""
    result = subprocess.run([str(c) for c in cmd], check=False, text=True, capture_output=True)
    if result.returncode:
        raise CommandFailed(redact(f"`{cmd[0]}` exited {result.returncode}: {result.stderr.strip()}"))
    return result.stdout.strip()


def proxy_secrets():
    """What would give away the proxy settings: texts to remove anywhere, and names to remove as whole words."""
    anywhere, names = set(), set()
    for key, value in os.environ.items():
        if not value or key.upper() not in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
            continue
        anywhere.add(value)
        if key.upper() == "NO_PROXY":
            names |= {entry.strip().lstrip("*.") for entry in value.split(",")}
            continue
        address = value.split("://", 1)[-1].rstrip("/")
        login, _, host = address.rpartition("@")
        user, _, password = login.partition(":")
        anywhere |= {address, host, login, password, urllib.parse.unquote(login), urllib.parse.unquote(password)}
        names |= {user, urllib.parse.unquote(user), re.sub(r":\d+$", "", host).strip("[]")}
    return anywhere - {""}, {n for n in names if re.search(r"\w", n)}


def redact(value):
    """The value with the proxy settings, and the login in any address, taken out of every text in it.

    Give it whole texts and cut them afterwards: half a password matches nothing.
    """
    if isinstance(value, dict):
        return {k: redact(v) for k, v in value.items()}
    if isinstance(value, list):
        return [redact(v) for v in value]
    if not isinstance(value, str):
        return value
    anywhere, names = proxy_secrets()
    for secret in sorted(anywhere, key=len, reverse=True):
        value = value.replace(secret, "[proxy]")
    for name in sorted(names, key=len, reverse=True):
        value = re.sub(rf"(?<!\w){re.escape(name)}(?!\w)", "[proxy]", value, flags=re.I)
    return re.sub(r"(\w://)[^\s/@]+@", r"\1[login]@", value)


def why_skipped(spec, reason):
    """Why an image --only leaves out has no time: a recipe nobody has written would stop it anywhere."""
    if "dockerfile" not in spec:
        return f"{NO_RECIPE}. Also: {reason}"
    if spec.get("untried"):
        return f"{reason}. Its recipe has never run"
    return reason


def fetch(url, headers=None):
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=120) as r:
        return r.read()


def download_speed(source):
    """Megabits per second over one connection for one file."""
    headers = {}
    if isinstance(source, tuple):
        repo, digest = source
        token = json.loads(fetch(f"https://auth.docker.io/token?service=registry.docker.io&scope=repository:{repo}:pull"))["token"]
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json"}
        base = f"https://registry-1.docker.io/v2/{repo}"
        index = json.loads(fetch(f"{base}/manifests/{digest}", headers))
        amd64 = next(m["digest"] for m in index["manifests"] if m["platform"].get("architecture") == "amd64")
        layers = json.loads(fetch(f"{base}/manifests/{amd64}", headers))["layers"]
        source = f"{base}/blobs/{max(layers, key=lambda x: x['size'])['digest']}"
    start = time.monotonic()
    size = len(fetch(source, headers))
    seconds = time.monotonic() - start
    return {"bytes": size, "seconds": round(seconds, 2), "mbit_per_s": round(size * 8 / 1e6 / seconds, 1)}


def network():
    out = {}
    for name, source in SPEED_FILES.items():
        try:
            out[name] = download_speed(source)
        except (OSError, KeyError, StopIteration, ValueError) as e:
            print(redact(f"download from {name}: {e}"), file=sys.stderr)
            out[name] = {"not_measured": "the download failed"}
    return out


def machine():
    info = {"cpus": os.cpu_count(), "arch": platform.machine(), "kernel": platform.release(), "os": platform.system()}
    try:
        cpuinfo = pathlib.Path("/proc/cpuinfo").read_text()
        info["cpu_model"] = re.search(r"model name\s*: (.*)", cpuinfo).group(1)
    except (OSError, AttributeError):
        info["cpu_model"] = platform.processor() or "not reported"
    server = json.loads(run("docker", "info", "--format", "{{json .}}"))
    info["docker_cpus"] = server["NCPU"]
    info["docker_memory_gib"] = round(server["MemTotal"] / 2**30, 1)
    info["docker"] = server["ServerVersion"]
    info["buildx"] = run("docker", "buildx", "version").split()[1]
    info["disk_free_gb"] = round(shutil.disk_usage(ROOT).free / 1e9)
    return info


class Builder:
    """An empty BuildKit builder, gone again on exit."""

    def __init__(self, ca_bundle):
        self.name = f"build-timing-{uuid.uuid4().hex[:8]}"
        self.ca = ca_bundle

    def __enter__(self):
        cmd = ["docker", "buildx", "create", "--name", self.name, "--driver", "docker-container"]
        with tempfile.TemporaryDirectory() as tmp:
            if os.environ.get("HTTPS_PROXY"):
                # On the host's network, so a proxy on 127.0.0.1 is reachable from the builder and its steps.
                cmd += ["--driver-opt", "network=host", "--buildkitd-flags", "--allow-insecure-entitlement network.host"]
                for key in ("HTTPS_PROXY", "NO_PROXY"):
                    if os.environ.get(key):
                        cmd += ["--driver-opt", f'"env.{key}={os.environ[key]}"']
            if self.ca:
                config = pathlib.Path(tmp) / "buildkitd.toml"
                hosts = ("docker.io", "gcr.io", "ghcr.io", "mirror.gcr.io", "quay.io")
                config.write_text("".join(f'[registry."{h}"]\n  ca=["{self.ca}"]\n' for h in hosts))
                cmd += ["--buildkitd-config", config]
            try:
                run(*cmd)
                inspect = run("docker", "buildx", "inspect", self.name, "--bootstrap")
            except BaseException as e:
                self.__exit__()
                if isinstance(e, CommandFailed):
                    raise NotBuilt("builder", str(e)) from e
                raise
        self.version = re.search(r"BuildKit version:\s*(\S+)", inspect).group(1)
        # The claim the whole measurement rests on, so check it rather than assume it.
        used = run("docker", "buildx", "du", "--builder", self.name, "--format", "{{.ID}}")
        if used:
            self.__exit__()
            raise NotBuilt("not empty", used)
        return self

    def __exit__(self, *_):
        subprocess.run(["docker", "buildx", "rm", "-f", self.name], capture_output=True, check=False)


def through_proxy(dockerfile, ca_bundle, tmp):
    """A copy of the Dockerfile whose RUN steps trust --ca-bundle; the original is left alone.

    Each stage that starts from an outside image and runs commands gets the certificate, the variables pip, Node,
    curl and git read it from, and, where it uses apt, https package sources (a proxy may carry only https).
    These are extra steps in the timing, marked by their `proxyca` copy.
    """
    text = dockerfile.read_text()
    parts = re.split(r"(?m)^(?=FROM )", text)
    stages, out = set(), [parts[0]]
    for part in parts[1:]:
        first, _, rest = part.partition("\n")
        m = re.match(r"FROM (?:--\S+ )*(\S+)(?: AS (\S+))?", first, re.I)
        extra = ""
        if m.group(1) not in stages and m.group(1) != "scratch" and re.search(r"(?m)^RUN ", rest):
            path = "/etc/proxyca/ca.crt"
            extra = f"COPY --from=proxyca ca.crt {path}\nENV " + " ".join(
                f"{k}={path}" for k in ("SSL_CERT_FILE", "PIP_CERT", "NODE_EXTRA_CA_CERTS", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO")
            ) + "\n"
            if "apt-get" in rest:
                extra += (
                    "RUN sed -i 's|http://|https://|g' /etc/apt/sources.list.d/* "
                    f"&& echo 'Acquire::https::CAInfo \"{path}\";' > /etc/apt/apt.conf.d/99proxyca\n"
                )
        stages.add(m.group(2))
        out.append(f"{first}\n{extra}{rest}")
    copy = tmp / "Dockerfile"
    copy.write_text("".join(out))
    ignore = dockerfile.with_name(dockerfile.name + ".dockerignore")
    if ignore.exists():
        shutil.copy(ignore, tmp / "Dockerfile.dockerignore")
    (tmp / "proxyca").mkdir()
    shutil.copy(ca_bundle, tmp / "proxyca" / "ca.crt")
    return copy, ["--build-context", f"proxyca={tmp / 'proxyca'}"]


def events(lines):
    for line in lines:
        try:
            yield json.loads(line)
        except ValueError:
            continue


def why_failed(lines):
    """The build's failure as NotBuilt's arguments: the reason, everything the first step to fail printed, and the step."""
    output, failed = {}, None
    for event in events(lines):
        for entry in event.get("logs") or []:
            output.setdefault(entry["vertex"], []).append(base64.b64decode(entry["data"]).decode(errors="replace"))
        for v in event.get("vertexes") or []:
            # A step stopped because another one failed says so; it is not the cause.
            if v.get("error") and "context canceled" not in v["error"] and failed is None:
                failed = v
    if failed is None:
        return "build", "\n".join(lines[-20:]), ""
    printed = "".join(output.get(failed["digest"], [])) + failed["error"]
    refused = r"403 Forbidden|Could not resolve|Could not connect|Unable to connect|Temporary failure|no such host|dial tcp|connection refused"
    # Its place in the Dockerfile and its instruction, which say which step it was without quoting any of it.
    place = re.match(r"\[(?:[\w.-]+ )?\d+/\d+\] [A-Z]+\b", re.sub(r"\s+", " ", failed["name"]))
    return "network" if re.search(refused, printed, re.I) else "step", f"{failed['name']}\n{printed}", place.group() if place else ""


def parse_steps(lines):
    """BuildKit's rawjson progress as [{name, seconds, start}], in start order. Raises on a cached step.

    A step that failed is left out: how long it took to fail says nothing about how long it takes.
    """
    names, spans, failed = {}, {}, set()
    for event in events(lines):
        for v in event.get("vertexes") or []:
            names[v["digest"]] = v["name"]
            if v.get("error"):
                failed.add(v["digest"])
            if v.get("cached"):
                raise NotBuilt("cached", v["name"])
            if v.get("started") and v.get("completed"):
                spans.setdefault(v["digest"], {})[v["started"]] = v["completed"]

    def when(s):
        # Nanoseconds are more than Python 3.10 reads.
        return datetime.datetime.fromisoformat(re.sub(r"(\.\d{1,6})\d*", lambda m: m.group(1).ljust(7, "0"), s).replace("Z", "+00:00"))

    steps = [
        (min(map(when, s)), names[d], sum((when(b) - when(a)).total_seconds() for a, b in s.items()))
        for d, s in spans.items()
        if d not in failed
    ]
    steps.sort(key=lambda s: s[0])
    first = steps[0][0] if steps else None
    return [{"name": n, "start": round((t - first).total_seconds(), 2), "seconds": round(sec, 2)} for t, n, sec in steps]


def build(image_id, spec, args):
    """One build from nothing: {seconds, image_bytes, steps, ...}. Raises NotBuilt or CommandFailed when it fails."""
    tag = f"build-timing/{image_id.replace('/', '-')}:{uuid.uuid4().hex[:8]}"
    with tempfile.TemporaryDirectory() as t, Builder(args.ca_bundle) as builder:
        tmp = pathlib.Path(t)
        steps = []
        if "git" in spec:
            start = time.monotonic()
            context = tmp / "source"
            try:
                run("git", "init", "-q", context)
                run("git", "-C", context, "fetch", "-q", "--depth", "1", spec["git"], spec["ref"])
                run("git", "-C", context, "checkout", "-q", "FETCH_HEAD")
            except CommandFailed as e:
                raise NotBuilt("source", str(e)) from e
            fetch_s = time.monotonic() - start
            steps.append({"name": "fetch the source", "start": 0, "seconds": round(fetch_s, 2)})
        else:
            context, fetch_s = ROOT / spec["local"], 0
        dockerfile = context / spec["dockerfile"]
        if not dockerfile.exists():
            raise NotBuilt("dockerfile", spec["dockerfile"])
        cmd = ["docker", "buildx", "build", "--builder", builder.name, "--progress", "rawjson", "--provenance=false", "--load", "-t", tag]
        for key, value in spec.get("args", {}).items():
            cmd += ["--build-arg", f"{key}={value}"]
        for key, value in spec.get("contexts", {}).items():
            cmd += ["--build-context", f"{key}={ROOT / value}"]
        if "target" in spec:
            cmd += ["--target", spec["target"]]
        if os.environ.get("HTTPS_PROXY"):
            cmd += ["--network", "host", "--allow", "network.host"]
            cmd += [f"--build-arg={k}={os.environ[k]}" for k in ("HTTPS_PROXY", "NO_PROXY") if os.environ.get(k)]
        if args.ca_bundle:
            dockerfile, extra = through_proxy(dockerfile, args.ca_bundle, tmp)
            cmd += extra
        cmd += ["-f", dockerfile, context]
        try:
            start = time.monotonic()
            result = subprocess.run([str(c) for c in cmd], text=True, capture_output=True, check=False)
            seconds = time.monotonic() - start
            log = result.stderr.splitlines()
            if result.returncode:
                raise NotBuilt(*why_failed(log), steps + parse_steps(log))
            size = int(run("docker", "image", "inspect", tag, "--format", "{{.Size}}"))
            for step in parse_steps(log):
                steps.append({**step, "start": round(step["start"] + fetch_s, 2)})
        finally:
            if not args.keep:
                subprocess.run(["docker", "image", "rm", "-f", tag], capture_output=True, check=False)
    return {"seconds": round(seconds + fetch_s, 1), "image_bytes": size, "buildkit": builder.version, "steps": steps, **({"tag": tag} if args.keep else {})}


def markdown(data):
    m, lines = data["machine"], []
    add = lines.append
    add(f"# Building the demo profile from source, {data['date'][:10]}\n")
    add("Written by `build_from_source.py`; the JSON beside this file has every step of every run.\n")
    built = [i for i in data["images"] if i["runs"]]
    profile = [i for i in built if i["blocks"]]
    missing = [i for i in data["images"] if not i["runs"]]
    total = sum(1 for i in data["images"] if i["blocks"])
    add(f"**{len(profile)} of the profile's {total} images were built.** "
        + ("The rest have no time here, so there is no total for the profile.\n" if len(profile) < total
           else f"One after another they took {data['profile_seconds']} s (the sum of the medians).\n"))
    add("## Conditions\n")
    add("| | |\n| --- | --- |")
    add(f"| Machine | {m['cpu_model']}, {m['docker_cpus']} CPUs, {m['docker_memory_gib']} GiB memory, {m['arch']} |")
    add(f"| Software | {m['os']} {m['kernel']}, Docker {m['docker']}, buildx {m['buildx']} |")
    for name, n in data["network"].items():
        add(f"| Download from {name} | " + (f"not measured: {n['not_measured']}" if "not_measured" in n
            else f"{n['mbit_per_s']} Mbit/s, one connection, {n['bytes'] / 1e6:.1f} MB") + " |")
    add(f"| Build cache | {data['conditions']['cache']} |")
    add(f"| Proxy | {data['conditions']['proxy']} |")
    add(f"| Alpha commit | `{data['commit'][:12]}`{' with uncommitted changes' if data['dirty'] else ''} |\n")
    if built:
        add("## Images\n")
        add("| Image | Runs | Median | Each run | Size in Docker |\n| --- | --- | --- | --- | --- |")
        for i in built:
            t = [r["seconds"] for r in i["runs"]]
            where = "" if i["blocks"] else " (base stack, not in the profile)"
            add(f"| `{i['id']}`{where} | {len(t)} | {statistics.median(t):.1f} s | {', '.join(f'{x} s' for x in t)} | {i['runs'][0]['image_bytes'] / 1e6:.0f} MB |")
        add("")
    for i in built:
        add(f"### Steps of `{i['id']}`\n")
        add("Median over the runs, for steps of a second or more. Steps overlap, so they do not add up to the image's time.\n")
        add("| Step | Seconds | Range |\n| --- | --- | --- |")
        seen = {}
        for r in i["runs"]:
            for s in r["steps"]:
                seen.setdefault(s["name"], []).append(s["seconds"])
        for name, t in seen.items():
            if statistics.median(t) >= 1:
                short = re.sub(r"\s+", " ", re.sub(r"@sha256:\w+", "", name)).replace("|", "\\|")
                short = short if len(short) <= 110 else short[:107] + "..."
                add(f"| `{short}` | {statistics.median(t):.1f} | {min(t):.1f} to {max(t):.1f} |")
        add("")
    if missing:
        add("## Not built, so not timed\n")
        add("| Image | For | Why |\n| --- | --- | --- |")
        for i in missing:
            add(f"| `{i['id']}` | {', '.join(i['blocks']) or 'base stack'} | {i['not_built']} |")
        add("")
        if any(i.get("finished_steps") for i in missing):
            add("The JSON lists the steps that did finish, under `finished_steps`. They are not a time for the image.\n")
    add("## What this leaves out\n")
    add("Model weights and data archives are downloaded, not built, whichever way the images arrive. "
        "So are Postgres and the watcher that restarts unhealthy services. Starting the builder and starting the stack are not timed either.")
    return "\n".join(lines) + "\n"


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--list", action="store_true", help="list the images and stop")
    p.add_argument("--only", action="append", choices=IMAGES, help="build only this image; repeat for more")
    p.add_argument("--reason", default="left out of this run", help="why the images --only leaves out were not built")
    p.add_argument("--runs", type=int, default=1, help="builds of each image, each from an empty cache")
    p.add_argument("--ca-bundle", type=pathlib.Path, help="certificates to trust, behind a proxy that re-signs TLS")
    p.add_argument("--keep", action="store_true", help="keep the built images")
    p.add_argument("--out", type=pathlib.Path, default=pathlib.Path("build-timing"), help="results path, without its extension")
    args = p.parse_args()
    if args.runs < 1:
        p.error("--runs must be at least 1")
    if args.list:
        for image_id, spec in IMAGES.items():
            state = "no recipe yet" if "dockerfile" not in spec else "untried recipe" if spec.get("untried") else "ready"
            print(f"{image_id:26} {state:15} {spec.get('git', 'this repository')}")
        return 0

    data = {
        "date": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "profile": "local-inference-demo",
        "commit": run("git", "-C", ROOT, "rev-parse", "HEAD"),
        "dirty": bool(run("git", "-C", ROOT, "status", "--porcelain")),
        "machine": machine(),
        "network": network(),
        "conditions": {
            "cache": "empty: a new BuildKit builder for every build, base images pulled again each time",
            "proxy": "none" if not os.environ.get("HTTPS_PROXY") else "HTTPS through a proxy"
            + (" that re-signs TLS, so stages that run commands have extra steps to trust it (`proxyca`)" if args.ca_bundle else ""),
        },
        "images": [],
    }
    failed = False
    args.out.parent.mkdir(parents=True, exist_ok=True)
    for image_id, spec in IMAGES.items():
        entry = {"id": image_id, "blocks": spec["blocks"], "source": spec.get("git", "this repository"), "ref": spec.get("ref", data["commit"]), "runs": []}
        data["images"].append(entry)
        if args.only and image_id not in args.only:
            entry["not_built"] = why_skipped(spec, args.reason)
        elif "dockerfile" not in spec:
            entry["not_built"] = NO_RECIPE
        else:
            for n in range(args.runs):
                print(f"{image_id}: build {n + 1} of {args.runs}", file=sys.stderr, flush=True)
                try:
                    entry["runs"].append(build(image_id, spec, args))
                except (NotBuilt, CommandFailed) as e:
                    # One failure voids the image: a median over the runs that happened to work would mislead.
                    failed, entry["runs"] = True, []
                    entry["finished_steps"] = getattr(e, "steps", [])
                    entry["not_built"] = getattr(e, "recorded", REASONS["docker"])
                    print(f"  {entry['not_built']}\n{redact(str(e))[-4000:]}", file=sys.stderr)
                    break
                print(f"  {entry['runs'][-1]['seconds']} s", file=sys.stderr, flush=True)
        of_profile = [i for i in data["images"] if i["blocks"]]
        complete = len(of_profile) == sum(1 for s in IMAGES.values() if s["blocks"]) and all(i["runs"] for i in of_profile)
        # null unless every image of the profile was built: a partial sum would read as the answer.
        data["profile_seconds"] = round(sum(statistics.median(r["seconds"] for r in i["runs"]) for i in of_profile), 1) if complete else None
        # Written after every image, so an interrupted run keeps what it measured.
        args.out.with_name(args.out.name + ".json").write_text(json.dumps(redact(data), indent=1) + "\n")
    args.out.with_name(args.out.name + ".md").write_text(markdown(redact(data)))
    print(f"wrote {args.out}.json and {args.out}.md", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
