# Adapter spec

Status: draft for discussion, Phase 0. Nothing here is enforced yet beyond what the tests in
`web/src/lib/kitchenSink/` check. The contribution model below is proposed, not agreed. Points marked
**A1** to **A10** are assumptions, listed together under [Open assumptions](#open-assumptions).

The Sink is a demonstration first ([plan](../README.md#plan)). "Version one" below means what follows if
it continues. The demonstration tries the listing rules with one invited submission, checked by a script and a
person, and asks for no changes to Alpha.

An adapter is the work that makes an upstream project a block: the code that wires it into the reference
stack, the manifest that describes it, and the tests that prove it still works. The upstream project is
not forked. Fixes go upstream.

## Listing and shipping

Anyone can list a block. Shipping one takes evidence.

|                       | Listed                                            | Shipped                                                 |
| --------------------- | ------------------------------------------------- | ------------------------------------------------------- |
| What it means         | The submission passed the automated checks        | The block is in a release file                          |
| Who decides           | The checks. No person approves a listing          | The release gate, with a person reading the licence     |
| What we stand behind  | Only what the checks measured. Not an endorsement | It ran with the rest of that release, night after night |
| Manifest `status`     | `candidate`                                       | Unchanged. The release file records shipping (A1)       |
| In `pull` bundles     | No                                                | Yes                                                     |
| In reference profiles | No                                                | Allowed                                                 |

Example: someone submits an MCP server that reads weather data. It passes the checks and is listed the
same day as `tools.weather`, a candidate. Builders can find it and add it to their own deployment. It
reaches a release only after it has passed the nightly tests for long enough and people are running it.

The ten seed blocks do not take this route. They stay hand built, as the reference set: the worked
examples a submitter copies and the baseline a candidate is tested against. For a release they need the
gate's tests and licence check, but not its usage test. The one exception is
[the demonstration release](#the-demonstration-release).

## What version one opens

Only slots Alpha already reads through a standard interface, so a submission is an image and a manifest,
with no Alpha code. A `tools` block also needs an https address, below. The same block can then serve
another frontend that speaks the interface. Listing opens to anyone after the demonstration, once the Sink
has its own repository (A8).

| Slot        | Interface               | How Alpha reads it today                                                        |
| ----------- | ----------------------- | ------------------------------------------------------------------------------- |
| `tools`     | MCP over https          | The operator's list at `/admin`, seeded from `MCP_SERVERS`                      |
| `model`     | OpenAI-compatible chat  | `OPENAI_BASE_URL`, or several endpoints in `OPENAI_API_BASE_URLS`               |
| `inference` | OpenAI-compatible chat  | The same, or an endpoint a signed-in person adds (`local-inference`)            |
| `speech`    | OpenAI-compatible audio | `READ_ALOUD_BASE_URL`; `TRANSCRIPTION_BASE_URL` with `TRANSCRIPTION_API=openai` |

`tools` is a new slot. No seed block is a plain MCP server, so the reference set has no example for it yet
(A2).

**A `tools` block needs https, and the operator provides it.** Alpha drops an MCP server whose address is
plain http, so a container that serves http is not enough by itself. The operator puts a proxy in front that
ends TLS, with a certificate Alpha's server trusts. The submitter ships no certificate, because it belongs
to the operator's own hostname. The address matters too:

- `/admin` takes only public addresses.
- `MCP_SERVERS` also takes the deployment's own `10.0.0.0/8` network, but not `172.16.0.0/12` or
  `192.168.0.0/16`, the ranges Docker uses by default.

Closed in version one, and hand built as now:

- **`safety`.** The Shieldstral guard does speak an OpenAI-compatible API, but every turn passes through
  it and it fails closed. A bad submission there declines real people's messages.
- **`search` and `knowledge`.** Each engine is code in Alpha, not an endpoint.
- **`agents`.** The sandbox has its own binding (`SANDBOX_URL`) and its own guards.

## Listing checks

All five are automated, and all must pass. A failure names the check and the reason, and the submitter
can try again. None of this is built.

| Check        | What must be true                                                                                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Format       | The manifest parses, the id is free, the slot is open, `status` is `candidate`, a maintainer is named                                                                                                                 |
| Licence      | The declared licence is an OSI-approved SPDX id and matches the licence file found upstream, for code and weights alike                                                                                               |
| Supply chain | Images are public and pinned by digest, weights by hash and in a format that does not carry code (GGUF, safetensors). There is a software bill of materials, and no known critical vulnerability with a fix available |
| Behaviour    | In a sandbox, the block starts, answers its interface's test calls within set limits, and reaches no host the manifest does not declare                                                                               |
| Ownership    | The submitter controls the repository and image namespace they submit                                                                                                                                                 |

**Behaviour, by interface.** For MCP: list the tools, call each one marked read-only with sample input,
and record a SHA-256 per tool. Alpha can already pin tools by that hash, so a tool that changes after
listing is left out. By default, Alpha skips its approval question only for a tool marked both
`readOnlyHint: true` and `openWorldHint: false`. So a tool that claims the first and writes is a failure, and so is one that claims
the second and reaches any outside host. For OpenAI-compatible endpoints: list the models
and complete one scripted request of the slot's kind, chat or audio. A model too large for the check
machines cannot be listed yet (A9).

**Ownership.** Control of a namespace, proved the way the
[MCP Registry](https://modelcontextprotocol.io/registry/about) does it: a GitHub sign-in or a DNS record
for the namespace, and a matching label on the image. Wrapping someone else's project is allowed. The
submitter then owns the adapter, and the listing says it is not upstream's (A3).

**Hosted-only services are refused** (A4). An endpoint we cannot run cannot be pinned, scanned or
sandboxed, and it can change after it passes.

**What the checks do not show.** That a block is good, or that it is safe. A patient attacker can behave
well in a sandbox, and a tool description can carry instructions aimed at the model. Listings say so in
plain words.

**Running strangers' code.** Checks run on isolated machines with no secrets and no write access to
the repository.

A listing is for one version. A new digest runs the checks again, and the old version stays listed until
the new one passes. Listings are also re-checked every `ttl_days`.

### Leaving the list

A listing that fails its re-check is marked failing, and is `evicted` if it still fails one `ttl_days`
later. A credible report of malice or a false ownership claim evicts it at once, and a person reviews
afterwards (A5). Evicted blocks stay in `blocks/` so old releases can still be rebuilt.

## The release gate

A candidate enters a release when all of these hold:

1. **Nightly tests.** It has passed every [conformance test](#conformance-tests-draft) except Pairwise
   for 14 nights in a row, on the version to be shipped (A6).
2. **Real usage.** At least three deployments not run by the submitter have reported using it (A7).
   Reporting is opt-in. Nothing in a block or a profile phones home.
3. **Licence.** A person has read the licence and set `license_checked`. The automated check does not.
4. **Maintainer.** The named maintainer has agreed to the release.
5. **Pairwise.** Once the first four hold, it passes the Pairwise test with the rest of the release.

Candidates run in their own nightly lane, each one alone on top of the reference profile, so a failing
candidate never holds up a release. Leaving Pairwise to last keeps the test matrix small.

**No candidate can pass this gate on Alpha today.** The gate includes the Dark test, and a submitted
block cannot be dark. Alpha has one flag, `mcp-servers`, for every MCP server together, and none for a
single extra model endpoint. The six flagless seed blocks have the same gap. The reference stack needs a
switch per block before the gate can run in full. That work waits until after the demonstration.

### The demonstration release

The demonstration makes one release, of seed blocks only, under lighter rules. This is the only exception to
the gate above, to the [conformance tests](#conformance-tests-draft) and to the
[release rules](flag-schema.md#releases) in the flag schema.

- **Tests.** Schema, Off and On must pass once, on the reference profile. There is no Dark, Pairwise or
  Rollback test and no nightly run. The release file records the date of that one run instead.
- **Licences.** No exception. A person reads the licence of every block in the release and sets
  `license_checked` first, because the download hands out other people's work (A10).

## What an adapter provides

This is the full list, for a block in a release. A version one submission leaves out item 2.

1. **A manifest** in `blocks/`, valid against the [flag schema](flag-schema.md).
2. **A flag.** One or more keys in `web/src/lib/chat/server/flagKeys.ts`, so the block can be dark. The
   flag gates the feature; env vars only say where the service is. A block that is switched on by an
   env var alone is accepted as a seed block but is not done. A submission leaves `alpha.flags` empty,
   because its author cannot add a key to Alpha. It must not name the shared `mcp-servers` flag: the
   resolver would then refuse any profile with one MCP block on and another off.
3. **A standard interface where one exists.** OpenAI-compatible for models, transcription and speech; MCP
   for tools; the existing search engine function in `openSearch.ts` for search. A new interface needs a
   reason in the manifest's `notes`.
4. **A self-host path.** A `selfhost/compose.yaml` profile, pinned by digest, or a documented hosted
   endpoint. A submission needs an image that runs (A4). No block may require a Current AI service to
   run (PRD, "Self-hostable").
5. **Conformance tests**, below.
6. **A named maintainer** for the adapter, upstream's where possible.

The manifest has no fields yet for the interface, image digests, declared hosts, tool hashes, submitter
or maintainer. They go into the [flag schema](flag-schema.md) and `schema.ts` together, before
listing opens.

## Conformance tests (draft)

A block, seed or candidate, enters a release only when all of these pass against the release's reference
profile. [The demonstration release](#the-demonstration-release) is the one exception. These
are separate from the listing checks above, which run without Alpha.

| Test     | What it checks                                                              |
| -------- | --------------------------------------------------------------------------- |
| Schema   | The manifest parses; its flags and env vars exist in Alpha                  |
| Off      | With the block off, no request reaches the upstream service                 |
| Dark     | With the block dark, the service is up and healthy, and no user reaches it  |
| On       | With the block on, one scripted chat turn uses it and records provenance    |
| Pairwise | On alongside each other block in the profile, the scripted turns still pass |
| Rollback | Switching on to off mid-session leaves no broken state                      |
| Licence  | `license_checked` is set and the licence is OSI-approved                    |

Only Schema exists today. The demonstration adds Off and On, run by hand or by a script. The rest wait for a
nightly runner, if the work continues.

## Open assumptions

Each is a default so the rest can be written down. None is settled.

| Id  | Assumption                                                                                      | If it is wrong                                                               |
| --- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| A1  | `status` says how a block came in (`seed` or `candidate`); release files say whether it shipped | Add a `released` status to the schema                                        |
| A2  | `tools` opens without a seed block as its example                                               | Build one reference MCP server by hand first                                 |
| A3  | Anyone may wrap a project they do not own, if the listing says so                               | Only upstream may submit, which is safer and lists far less                  |
| A4  | A submission must be something we can run; hosted-only services wait                            | Hosted endpoints get a separate, weaker label                                |
| A5  | One maintainer of the Sink may evict on a report, before review                                 | Name who decides, and how fast                                               |
| A6  | 14 nights in a row is enough                                                                    | Change the number after the first month of nightly runs                      |
| A7  | Three outside deployments, by opt-in report, count as real usage                                | Find another signal; self-hosted installs report nothing by default          |
| A8  | Listing opens to anyone only after the demonstration, and after the repository split            | Open it during the demonstration, which means building all five checks first |
| A9  | Models too large for the check machines wait, and are hand built if we want them                | Pay for larger machines, or accept a weaker check                            |
| A10 | The demonstration release waits until a person has read every licence in it                     | Fetch each file from upstream at `pull` time, so that we hand out nothing    |

## Open questions

- Who reviews partner adapters without becoming the bottleneck (PRD question 4). Proposed answer: nobody
  reviews a listing. People are needed for the licence, for eviction, and for the closed slots.
- Whether a slot holds one block or several (question 3). The schema allows several, and open listing
  assumes it. Alpha reads only one read-aloud and one transcription server at a time, so there a
  profile picks one.
- Whether non-OSI model licences, such as SEA-LION v4.8's, can ever enter a release. The reference set
  does not meet the listing rule today: `model.sea-lion` and `safety.coop` would both fail the licence
  check as their manifests stand.
