# Kitchen Sink

Pre-integrated open source AI, behind feature flags. Builders switch a block on in configuration instead
of rebuilding it with a coding agent or renting it from a frontier API.

This is Phase 0 ("Shape") of the Kitchen Sink PRD (draft, Slack canvas, 2026-12-04): the flag schema, a
draft adapter spec and a seed set of about ten blocks. Nothing here changes how Alpha runs today.

## What is here

| Path                                  | What it holds                                                   |
| ------------------------------------- | --------------------------------------------------------------- |
| `spec/flag-schema.md`                 | The four flag states, the block manifest and the profile format |
| `spec/adapter-spec.md`                | Draft: what a block must provide to enter the Sink               |
| `blocks/`                             | One manifest per block. Ten seed blocks                          |
| `queue/requests.yaml`                 | Cache misses: blocks partners asked for that are not built yet   |
| `profiles/local-inference-demo.yaml`  | The reference profile behind the local inference demo            |
| `web/src/lib/kitchenSink/`            | The schema (zod), the loader and the resolver, with tests        |

## How a block reaches Alpha

A block does not add a flag system. It names flags Alpha already has (`web/src/lib/chat/server/flagKeys.ts`)
and env vars Alpha already declares (`web/config/env-manifest.mjs`). The resolver turns a profile into an
`ALPHA_FLAGS` value, which a self-hosted Alpha already reads, and lists what stops the profile from running.

```sh
cd web && CI_HERMETIC=true npx vitest run --project=server-fast src/lib/kitchenSink
```

The tests fail if a block names a flag or env var Alpha does not have, so a renamed flag cannot leave a
block pointing at nothing.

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

## Open items before the first release

- **Licences.** Every block has `license_checked: null`. A person reads each upstream licence and dates it.
  SEA-LION v4.8 sits on a Nemotron base whose licence is not OSI-approved, which the PRD's "OSI-approved
  only" rule would exclude. Coop's licence is not recorded yet.
- **Flags for the six flagless blocks**, above.
- **Hosted deployments.** `ALPHA_FLAGS` is read only without PostHog. A hosted deployment needs the Stack
  Control Plane to write the same keys to PostHog.
- **Release manifests and nightly tests** (PRD P0) are Phase 1.
