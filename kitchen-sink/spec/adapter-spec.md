# Adapter spec

Status: draft for discussion, Phase 0. Nothing here is enforced yet beyond what the tests in
`web/src/lib/kitchenSink/` check.

An adapter is the work that makes an upstream project a block: the code that wires it into the reference
stack, the manifest that describes it, and the tests that prove it still works. The upstream project is
not forked. Fixes go upstream.

## What an adapter provides

1. **A manifest** in `blocks/`, valid against the [flag schema](flag-schema.md).
2. **A flag.** One or more keys in `web/src/lib/chat/server/flagKeys.ts`, so the block can be dark. The
   flag gates the feature; env vars only say where the service is. A block that is switched on by an
   env var alone is accepted as a seed block but is not done.
3. **A standard interface where one exists.** OpenAI-compatible for models, transcription and speech; MCP
   for tools; the existing search engine function in `openSearch.ts` for search. A new interface needs a
   reason in the manifest's `notes`.
4. **A self-host path.** A `selfhost/compose.yaml` profile, pinned by digest, or a documented hosted
   endpoint. No block may require a Current AI service to run (PRD, "Self-hostable").
5. **Conformance tests**, below.
6. **A named maintainer** for the adapter, upstream's where possible.

## Conformance tests (draft)

A block enters a release only when all of these pass against the release's reference profile.

| Test          | What it checks                                                              |
| ------------- | --------------------------------------------------------------------------- |
| Schema        | The manifest parses; its flags and env vars exist in Alpha                  |
| Off           | With the block off, no request reaches the upstream service                 |
| Dark          | With the block dark, the service is up and healthy, and no user reaches it  |
| On            | With the block on, one scripted chat turn uses it and records provenance    |
| Pairwise      | On alongside each other block in the profile, the scripted turns still pass |
| Rollback      | Switching on to off mid-session leaves no broken state                      |
| Licence       | `license_checked` is set and the licence is OSI-approved                    |

Only Schema exists today. The rest need the nightly runner (PRD P0, Phase 1).

## Review

Open questions from the PRD that this spec does not settle:

- Who reviews partner adapters, and how they avoid becoming the bottleneck (PRD question 4).
- Whether a slot holds one block or several (question 3). The schema allows several.
- Whether non-OSI model licences, such as SEA-LION v4.8's, can ever enter a release.
