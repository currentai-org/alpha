# Pantry

Pre-integrated open source AI, behind feature flags. Builders switch a block on in configuration instead
of rebuilding it with a coding agent or renting it from a frontier API.

This is Phase 0 ("Shape") of the Kitchen Sink PRD (draft, Slack canvas, 2026-12-04): the flag schema, a
draft adapter spec and a seed set of about ten blocks. Nothing here changes how Alpha runs today.

## What it is for now

A demonstration. It should show whether pre-caching the build is **viable** (a tested stack arrives ready to
run, faster than building it) and **useful** (people experiment with it, or build on each other's blocks).

Two rules keep it cheap. It asks for no changes to Alpha, and it stays on its own branch, which takes updates
from `main` now and then.

Alpha is the stack it runs on, not what it is about. A block that speaks a standard interface can move to
another frontend: only the `alpha:` section of its manifest is specific to this one.

## What is here

| Path                                 | What it holds                                                   |
| ------------------------------------ | --------------------------------------------------------------- |
| `spec/flag-schema.md`                | The four flag states, the block manifest and the profile format |
| `spec/adapter-spec.md`               | Draft: how a block gets listed, and what it takes to ship       |
| `blocks/`                            | One manifest per block. Ten seed blocks                         |
| `queue/requests.yaml`                | Cache misses: blocks partners asked for that are not built yet  |
| `profiles/local-inference-demo.yaml` | The reference profile behind the local inference demo           |
| `web/src/lib/pantry/`                | The schema, loader, resolver and commands, with tests           |

## How a block reaches Alpha

A block does not add a flag system. It names flags Alpha already has (`web/src/lib/chat/server/flagKeys.ts`)
and env vars Alpha already declares (`web/config/env-manifest.mjs`). The resolver turns a profile into an
`ALPHA_FLAGS` value, which a self-hosted Alpha already reads, and lists what stops the profile from running.

```sh
cd web && CI_HERMETIC=true npx vitest run --project=server-fast src/lib/pantry
```

The tests fail if a block names a flag or env var Alpha does not have, so a renamed flag cannot leave a
block pointing at nothing.

### Change a running stack

`change.ts` shows what a profile would change in a self-hosted Alpha's env file, and `--apply` writes it. For
example, a stack runs the demo profile and you turn one line of the profile to `search.searxng: off`:

```sh
cd web
npx vite-node --script src/lib/pantry/change.ts local-inference-demo ../selfhost/.env
```

```text
  search.searxng: Compose profile searxng: removed (stop searxng)
kept: 1 ALPHA_FLAGS entry that no block names
kept: 1 COMPOSE_PROFILES entry that no block names
nothing written; add --apply to write it
```

It also warns, on stderr, that Alpha has no flag for search, so `SEARXNG_URL` has to be unset by hand. The same
command with `--apply`:

```text
  search.searxng: Compose profile searxng: removed (stop searxng)
kept: 1 ALPHA_FLAGS entry that no block names
kept: 1 COMPOSE_PROFILES entry that no block names
written; the old file is ../selfhost/.env.before-20261230T003344.408Z
nothing has restarted yet. Run, with any -f options you start the stack with:
  cd ../selfhost
  docker compose up -d
  docker compose stop searxng
```

- It writes only the `ALPHA_FLAGS` and `COMPOSE_PROFILES` lines. Your own entries in them stay, and are
  counted, not shown. A flag or Compose profile that a block names follows the profile.
- It refuses a file it could misread, such as one that sets either name twice, and says which line.
- `docker compose up` leaves a service running after its profile is gone, so the last command stops it by name.
- To go back, move the old file over `.env` and run `docker compose up -d`. Stop by name any service the change
  had started.
- It reads the env file only. `--profile` options, or `COMPOSE_PROFILES` set in your shell, are not in it.
- `--json | tail -n 1` gives the changes as a list of `{path, from, to, needs}`.

## How a block gets in

Proposed, not agreed, and mostly for after the demonstration, which tries it with one invited submission.
Version one is what follows if the work continues. The rules are in the
[adapter spec](spec/adapter-spec.md#listing-and-shipping), with every open assumption numbered.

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
dark. The fix is a flag for each, following `one-chat-sandbox` and `SANDBOX_URL`. That is a change to Alpha,
so the demonstration does without it and runs those six on or off.

## Plan

### Phase 0, December: shape (this branch)

- [x] Flag schema, draft adapter spec, ten seed blocks, demo profile, request queue.
- [ ] Read and date every upstream licence (`license_checked`). SEA-LION v4.8 sits on a Nemotron base
      whose licence is not OSI-approved, which the PRD's "OSI-approved only" rule would exclude. Coop's
      is Apache-2.0, though no person has dated it yet.
- [ ] Agree the open contribution model, and its assumptions A1 to A10
      ([adapter spec](spec/adapter-spec.md#open-assumptions)).
- [x] Settle the name before the split, while renaming is cheap: Pantry (was Kitchen Sink).
- [ ] Lean experiment: prove "dark means ready" over profile resolution ([notes](notes/lean.md)).

### Phase 1, Q1 2027: demonstration

Is it viable?

- [ ] **Download it pre-built** ([spec](spec/download.md)), for the reference profile only: one command
      fetches every block that is not `off`, dark ones included, checked and ready to run offline.
- [ ] One release file for that profile, under the lighter rules for
      [the demonstration release](spec/adapter-spec.md#the-demonstration-release). A person reads the licence
      of every block in it first.
- [ ] Time it: from the download to a first answer, against building the same profile from source and
      against the from-scratch builds in PRD section 9.

Is it useful?

- [ ] **Experimentation.** Someone swaps a block in a profile, for example one speech server for another, and
      has it running without a build.
- [ ] **Collaboration.** One person outside the team submits a block under the listing rules, and someone
      else runs it. A script and a person run the checks. The automated service comes later. A speech or
      model server is the easier first case: an MCP server
      [needs https](spec/adapter-spec.md#what-version-one-opens).
- [ ] Write down any other use people ask for.

### Gate, end of Q1

Continue, narrow or stop, on two things: the times above, and whether anyone outside the team used it
without our help.

### If it continues

Nothing here starts before the gate.

- Version one of [open listing](spec/adapter-spec.md#listing-and-shipping): the submission fields in the flag
  schema, the five automated checks, and a nightly lane for candidates.
- Its own repository, before strangers submit. See below.
- The full release gate, which needs every block to be able to go dark: a flag for each of the six flagless
  seed blocks, and a switch for each submitted one.
- Nightly conformance runs, and regular releases.
- Hosted deployments: `ALPHA_FLAGS` is read only without PostHog, so the Stack Control Plane would write the
  same keys to PostHog.
- More slots, starting with `search`, once each has a standard interface. Credit reporting, the builder
  entry point.

## Where this lives

On its own branch of Alpha for the demonstration. In its own repository if it continues.

It starts in Alpha because every seed block is an Alpha feature, and the one real check (a block names
only flags and env vars Alpha has) needs Alpha's source beside it.

It would move out because the download makes it a distribution, not a feature:

- **Its own release train.** Alpha tags semver releases with one image each. A Pantry release is `YYYY.MM`:
  other projects' images, model weights and archives that passed together, gigabytes per profile.
- **Not only Alpha.** Another gateway stack can use blocks without Alpha's code, CI or merge
  queue, and a separate repository answers the PRD's neutrality risk.
- **Anyone can contribute directly.** Listing a block should not need access to Alpha, and the listing
  checks run strangers' code, which should stay away from Alpha's CI.

After the split:

| Stays in Alpha                                         | Moves to the Pantry repository                        |
| ------------------------------------------------------ | ----------------------------------------------------- |
| `web/src/lib/pantry/` (schema copy, resolver)          | `spec/`, `blocks/`, `queue/`, `profiles/`             |
| The test that Alpha's bindings name real flags and env | `releases/`, listing checks, nightly conformance runs |
| `selfhost/bundle.sh`, which the download builds on     | The download tool and the CI that builds bundles      |

Alpha's test then reads a pinned Pantry release instead of this folder, the way self-hosters pin an
Alpha tag.
