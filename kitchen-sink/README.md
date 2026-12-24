# Kitchen Sink

Pre-integrated open source AI, behind feature flags. Builders switch a block on in configuration instead
of rebuilding it with a coding agent or renting it from a frontier API.

This is Phase 0 ("Shape") of the Kitchen Sink PRD (draft, Slack canvas, 2026-12-04): the flag schema, a
draft adapter spec and a seed set of about ten blocks. Nothing here changes how Alpha runs today.

## What is here

| Path                                 | What it holds                                                   |
| ------------------------------------ | --------------------------------------------------------------- |
| `spec/flag-schema.md`                | The four flag states, the block manifest and the profile format |
| `spec/adapter-spec.md`               | Draft: how a block gets listed, and what it takes to ship       |
| `blocks/`                            | One manifest per block. Ten seed blocks                         |
| `queue/requests.yaml`                | Cache misses: blocks partners asked for that are not built yet  |
| `profiles/local-inference-demo.yaml` | The reference profile behind the local inference demo           |
| `web/src/lib/kitchenSink/`           | The schema (zod), the loader and the resolver, with tests       |

## How a block reaches Alpha

A block does not add a flag system. It names flags Alpha already has (`web/src/lib/chat/server/flagKeys.ts`)
and env vars Alpha already declares (`web/config/env-manifest.mjs`). The resolver turns a profile into an
`ALPHA_FLAGS` value, which a self-hosted Alpha already reads, and lists what stops the profile from running.

```sh
cd web && CI_HERMETIC=true npx vitest run --project=server-fast src/lib/kitchenSink
```

The tests fail if a block names a flag or env var Alpha does not have, so a renamed flag cannot leave a
block pointing at nothing.

## How a block gets in

Proposed, not agreed. The rules are in the [adapter spec](spec/adapter-spec.md#listing-and-shipping),
with every open assumption numbered.

- **Listing is open.** Anyone's submission is listed as a `candidate` once it passes automated checks:
  format, licence, supply chain, behaviour in a sandbox, and proof of ownership. No person approves it.
- **Shipping is gated.** A candidate enters a release after a run of clean nightly tests, real use
  outside the submitter's own deployments, and a person reading the licence.
- **Version one opens four slots:** `tools` (MCP servers), and `model`, `inference` and `speech`
  (OpenAI-compatible endpoints). Alpha already reads these through a standard interface. `safety`, `search`,
  `knowledge` and `agents` stay hand built.
- **The ten seed blocks stay hand built,** as the reference set.

## The seed set

| Block                 | Upstream                   | Alpha flag         | Can be dark |
| --------------------- | -------------------------- | ------------------ | ----------- |
| `inference.llama-cpp` | ggml-org/llama.cpp         | `local-inference`  | yes         |
| `speech.asr`          | Whisper-compatible server  | `dictation`        | yes         |
| `speech.tts`          | Kokoro                     | `read-aloud`       | yes         |
| `agents.sandbox`      | Alpha `sandbox/`           | `one-chat-sandbox` | yes         |
| `model.apertus`       | Swiss AI Apertus           | none               | no          |
| `model.sea-lion`      | AI Singapore SEA-LION v4.8 | none               | no          |
| `safety.shieldstral`  | Mistral Shieldstral        | none               | no          |
| `safety.coop`         | ROOST Coop                 | none               | no          |
| `search.searxng`      | SearXNG                    | none               | no          |
| `knowledge.kiwix`     | Kiwix                      | none               | no          |

Six of ten are switched on by an env var or a model allowlist, not a flag. They can be on or off, never
dark. That is the first real finding, and the first engineering task: give each one a flag, following
`one-chat-sandbox` and `SANDBOX_URL` (AGENTS.md, "A flag decides whether a feature is on").

## Plan

### Phase 0, December: shape (this branch)

- [x] Flag schema, draft adapter spec, ten seed blocks, demo profile, request queue.
- [ ] Read and date every upstream licence (`license_checked`). SEA-LION v4.8 sits on a Nemotron base
      whose licence is not OSI-approved, which the PRD's "OSI-approved only" rule would exclude. Coop's
      licence is not recorded yet.
- [ ] Agree the open contribution model, and its assumptions A1 to A9
      ([adapter spec](spec/adapter-spec.md#open-assumptions)).
- [ ] Settle the name before the split, while renaming is cheap.
- [ ] Lean experiment: prove "dark means ready" over profile resolution ([notes](notes/lean.md)).

### Phase 1, Q1 2027: first release

- [ ] A flag for each of the six flagless blocks, so every seed block can be dark.
- [ ] A switch in Alpha for each submitted block. Every MCP server shares one flag today, so a candidate
      cannot be dark, and so cannot ship.
- [ ] Release files, `releases/<YYYY.MM>.yaml` ([flag schema](spec/flag-schema.md#releases)).
- [ ] Nightly conformance runs against the reference profile ([adapter spec](spec/adapter-spec.md)).
- [ ] **Download it pre-built** ([spec](spec/download.md)): one command fetches every block a profile
      turns on, built, signed and checked, ready to run offline.
- [ ] **Split into its own repository** before the first release is tagged. See below.
- [ ] **Open listing** in the four version one slots, after the split (A8): the submission fields in the
      flag schema, the five listing checks, and a nightly lane for candidates. The first release holds seed
      blocks only, and does not wait for this.
- [ ] Hosted deployments: `ALPHA_FLAGS` is read only without PostHog, so the Stack Control Plane writes
      the same keys to PostHog.

### Gate, end of Q1

Continue, narrow or stop on the numbers from the three reference builds (PRD section 9).

### Phase 2, Q2 2027: open up

The first candidates through the release gate. More slots opened, starting with `search`, once each has a
standard interface. Credit reporting, the builder entry point.

The PRD puts partner adapters here. This plan moves listing forward to Phase 1 and keeps shipping here.

## Where this lives

Here for Phase 0, in its own repository from the first release.

It starts in Alpha because every seed block is an Alpha feature, and the one real check (a block names
only flags and env vars Alpha has) needs Alpha's source beside it.

It moves out because the download makes it a distribution, not a feature:

- **Its own release train.** Alpha tags semver releases with one image each. A Sink release is `YYYY.MM`:
  other projects' images, model weights and archives that passed together, gigabytes per profile.
- **Not only Alpha.** A gateway stack like UNICC's can use blocks without Alpha's code, CI or merge
  queue, and a separate repository answers the PRD's neutrality risk.
- **Anyone can contribute directly.** Listing a block should not need access to Alpha, and the listing
  checks run strangers' code, which should stay away from Alpha's CI.

After the split:

| Stays in Alpha                                         | Moves to the Sink repository                          |
| ------------------------------------------------------ | ----------------------------------------------------- |
| `web/src/lib/kitchenSink/` (schema copy, resolver)     | `spec/`, `blocks/`, `queue/`, `profiles/`             |
| The test that Alpha's bindings name real flags and env | `releases/`, listing checks, nightly conformance runs |
| `selfhost/bundle.sh`, which the download builds on     | The download tool and the CI that builds bundles      |

Alpha's test then reads a pinned Sink release instead of this folder, the way self-hosters pin an
Alpha tag.
