# Flag schema

Status: draft, Phase 0. The code version is `web/src/lib/pantry/schema.ts`; change both together.

## Flag states

| State     | Deployed | Served | Required env must be set |
| --------- | -------- | ------ | ------------------------ |
| `off`     | no       | no     | no                       |
| `dark`    | yes      | no     | yes                      |
| `on`      | yes      | yes    | yes                      |
| `default` | yes      | yes    | yes                      |

`default` is `on`, plus a statement that new deployments made from this profile start with it on.

A block can only be `dark` if Alpha has a flag for it. Without one, deploying the block serves it.

## Block ids

`slot.name`, lowercase: `speech.tts`, `model.apertus`. The slot groups blocks that do the same job, so a
profile can hold two blocks per slot when builders need a choice (PRD open question 3).

Block ids are not PostHog keys. PostHog rejects dots. A block points at Alpha's keys instead.

## Block manifest

One file per block, `blocks/<id>.yaml`.

```yaml
id: speech.tts
slot: speech                 # must match the id's first part
title: Read aloud (text to speech)
summary: One sentence a builder can act on.
status: seed                 # candidate | seed | evicted
upstream:
  project: hexgrad/Kokoro-82M
  url: https://huggingface.co/hexgrad/Kokoro-82M
  license: Apache-2.0        # SPDX, or LicenseRef-* / NOASSERTION
  license_checked: null      # ISO date a person read the licence
alpha:
  flags: [read-aloud]        # keys in flagKeys.ts; all go on when served
  env:
    required: []             # names in env-manifest.mjs
    optional: [READ_ALOUD_BASE_URL]
    # bypass: [<NAME>]       # optional: variables that can serve the block whatever its flags say
  models: []                 # model ids, for model blocks
  # selfhost_profile: <name> # optional: a selfhost/compose.yaml profile
requires: []                 # blocks that must be served before this one is dark or on
ttl_days: 30                 # re-test interval against new upstream versions
notes: Optional.
```

## Profile

A deployment's choice for each block. An unlisted block is left to Alpha's own defaults, so it may not
share an Alpha flag with a listed one: setting the flag would decide the unlisted block too, unchecked.
That is an error whatever the listed block's state. List both.

```yaml
pantry: "2027.01"            # quoted: unquoted 2027.10 parses as 2027.1
base: potluck-alpha
flags:
  inference.llama-cpp: default
  speech.tts: dark
  model.sea-lion: off
```

## Resolution

`resolveProfile` returns an `ALPHA_FLAGS` string and two lists.

Errors (the profile cannot deploy as written):

- a block that does not exist (a cache miss)
- `dark` on a block with no Alpha flag
- a deployed block with required env unset
- a served block whose `requires` are not served
- a dark block whose `requires` are not served (dark is not enough)
- two blocks that want one Alpha flag both on and off
- a dark block that shares an Alpha flag with any other dark or off block
- a listed block that shares an Alpha flag with an unlisted one
- an evicted block that is not off

Together these keep a promise: if a profile resolves with no errors, it still does after any one `dark`
block is switched on. The result keeps the same promise, so every dark block can be switched on, one at a
time, in any order. The cost is that a block and the block it requires cannot both be dark. Serve the
dependency first, then add the dependent block as dark.

Two alternatives behind one Alpha flag, such as two dictation servers, cannot be swapped by turning one on
and the other off or leaving it out. Both profiles would give the same `ALPHA_FLAGS`, and only the env
values say which server runs, which `resolveProfile` never reads. Swapping them in a profile needs a way
to say they are alternatives, which this schema does not have yet.

Warnings (the profile deploys, but the flags alone may not do what it says):

- `off` on a flagless block, where only unsetting its env or leaving its model out of the allowlist keeps
  it off
- `off` or `dark` on a block whose manifest lists `bypass` variables

`inference.llama-cpp` is the case for `bypass`. Its flag, `local-inference`, stops only the servers people
add. While `OPENAI_BASE_URL`, `OPENAI_API_BASE_URLS` or the file `ALPHA_MODELS_FILE` names points at
llama.cpp, it still answers everyone's chats, so it is neither off nor dark. This is a warning and not an
error because `resolveProfile` cannot tell which server an address belongs to. For the same reason it
appears even when those variables are unset or name another server.

## Releases (Phase 1, not built)

`releases/<YYYY.MM>.yaml` will list each block id, its upstream version or digest, its licence and the
nightly run it passed. A release needs every block's `license_checked` set. Each release also
publishes pre-built bundles per profile ([download](download.md)).

[The demonstration release](adapter-spec.md#the-demonstration-release) is the one exception: it records a
single test run in place of a nightly one. It still needs every `license_checked` set.
