# Download it pre-built

Status: draft, Phase 1. `pull` and `load` work in part: [what they do today](../download/README.md).

A builder picks the blocks they want and gets all of them, built and tested together, in one download.
No build step, no hunting for model files, and it runs with no internet once it lands.

```sh
pantry pull profiles/local-inference-demo.yaml --release 2027.01 ./bundle
pantry load ./bundle        # on the target machine, online or not
```

## What `pull` fetches

Every block the profile marks `on`, `default` or `dark`. Dark blocks come too, because dark means
deployed. `off` blocks do not.

For each block, from the release file:

- its container images, by digest
- its model weights (GGUF and similar), by hash
- its data, such as a Kiwix ZIM archive, by hash
- its licence text, and the release's software bill of materials

Plus a `SHA256SUMS` and the release's signature, which `load` checks before it touches Docker.

## How it is built

`selfhost/bundle.sh save` already does this for one machine: it saves every image a set of compose
profiles runs, the models and the embedder, with checksums. Today it needs `docker compose up --build`
on that machine first.

The Pantry version moves that into release CI:

1. The release job builds each reference profile once and runs the conformance tests on it.
2. It saves the bundle as an OCI artifact per profile and signs it with cosign, as Alpha's images are.
3. `pull` downloads the profile's bundle, or assembles one from per-block layers for a custom profile.

Per-block layers matter: two profiles sharing llama.cpp and a 4 GB model should not each ship them.

## Open questions

- Hosting. Model weights can be large, and some licences restrict redistribution. Do we mirror, or
  fetch from upstream by hash at `pull` time?
- Whether `pull` resolves the profile itself, or only takes the pre-built reference profiles at first.
- Hardware variants: CPU and GPU builds of the same block.
