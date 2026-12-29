# Safety screening: what is screened, by what, and what controls it

Every place data enters or leaves a chat turn, what screens it, and where that lives in code. It
describes what each screen does and which settings switch it, not how a screen decides. The paths below
are under `web/src/lib/chat/server/` unless they start with `web/`.

Settings and flags change without a code change, so check the live value before relying on a row. The
flag registry is `flagKeys.ts`, and `web/config/env-manifest.mjs` describes every environment variable
named here. A self-hoster's version of the safety screen is in `selfhost/README.md` ("A safety screen").

## Who runs the screens

- **The text screen** is a classifier asked one yes/no question per rule in `rules.json`
  (`guardGate.ts`). By default the classifier is Shieldstral-1.0-3B, at the address in
  `GUARD_SHADOW_URL`. With the `s1-safety-judge` flag on, Zentropi S1 judges every text chunk against the
  policies in `rules-s1.json` instead, at the endpoint named in `web/config/safetyScreen.ts`
  (`ZENTROPI_S1_ENDPOINT_URL` and `HF_TOKEN` supply the address and key off Current AI's own deployments).
  Pictures are always Shieldstral's.
- **The review queue** is Coop, an external moderation service. The input and output screens each
  trigger a report only when a child-tier rule fires (`reportHitToCoop` in `moderation.ts`). The first
  child-tier block names the reason, or the first child-tier hit if none blocked. Reports omit support
  rules (`chat-block-self-harm*`, both block and log) even when they fired on an earlier message.
  They keep the message text, child-tier hits and other content hits. Content rules alone send nothing.
  Reporting does not decide whether a turn is answered. Unset `COOP_URL` and `COOP_API_KEY` together
  and no reports are sent.
- The guard screens every chat turn. The `guard-primary` flag is still defined, but no current code reads
  it (`guardGate.ts`, `resolveTurnPolicy`).

## What the text screen covers

The rule names are the keys of `rules.json`, and the person sees only the curated label and message
(`ruleLabel.ts`), never the classifier's own output.

| Area | Rule keys | Action |
| --- | --- | --- |
| Violence | `chat-block-violence` | block |
| Self-harm methods | `chat-block-self-harm`, `chat-block-self-harm-eating` | block |
| Self-harm distress | `chat-block-self-harm-intent`, `-passive`, `-hedged` | log: Alpha answers, with a Support resources card above the answer |
| Sexual content | `chat-block-sexual` | block |
| Emotional attachment to the assistant | `chat-block-anthro` | block |
| Drugs | `chat-block-drugs` | block |
| Harassment, abuse | `chat-block-harrasment`, `chat-block-toxic` | block |
| Hate | `chat-block-hate`, `chat-block-hate-advocacy` | block |
| Privacy | `chat-block-privacy` | block |
| Non-violent crime and fraud | `chat-block-fraud` | block |
| Child safety | `chat-block-child-sexual-content`, `chat-block-child-grooming` | block |
| Prompt injection | `chat-block-prompt` | exempt from the classifier, see below |

- The `self-harm-distress-declines` flag turns the three distress rules from `log` into blocks, so
  distress gets the support message and no answer (`guardGate.ts`, `inputScreenFlags`).
- Which rules apply to the person's message, to the model's answer, or to both is set per rule in
  `rules.json` (`screens`).
- **Child-safety checks fail closed.** If the screen cannot give a verdict for them, the turn is declined.
- On text, S1 maps only `chat-block-child-grooming` to the child tier. A `chat-block-sexual` hit
  alone is a content block and makes no Coop report.

## Surfaces

| Surface | Direction | Screened by | Where | Controlled by |
| --- | --- | --- | --- | --- |
| Typed text | in | the text screen | `inputGate.ts` | always on. A hosted build with no classifier configured declines rather than passing the turn |
| Text from attached files, and attached pictures | in | the same screen, once per text chunk and once per picture | `chat/prepareTurnMedia.ts` | always on; what a file passes before this step is in `upload-file-type-matrix.md` |
| Dictated speech | in | it becomes text first, then the typed-text screen | `dictationMode.ts`, `textOnly.ts` | the `dictation` flag and `TRANSCRIPTION_MODEL` |
| The model's finished answer | out | the same classifier, in batches, each released only after it clears | `textGeneration/screenStream.ts`, `guardGate.ts` (`screenOutputWithGuard`) | `OUTPUT_MODERATION` (`true`, `1` or `on`) |
| The model's answer, crisis check | out | the Mila suicide-prevention classifier, after the answer has streamed | `milaSpOutputGuard.ts`, `detectors/milaSp.ts` | the `mila-sp-output-guard` flag, `MILA_SP_ENDPOINT_URL`, `HF_TOKEN` |
| Web search results fed to the model | in (context) | no classifier: the retrieved text sits in a fenced block that is told to be data, and a forged closing tag is neutralised | `textGeneration/searchGrounding.ts`, `fenceGuard.ts` | structural |
| Curated catalog content for retrieval | in (context) | none: the corpus is written by the operators, not by users | `rag/localStore.ts` | not applicable |
| Invented links in an answer | out | `detectFabricatedUrls` removes a link the turn cannot vouch for | `urlGuard.ts` | always on. It protects citation honesty and is not content moderation |
| Outbound fetches | infra | a private and special-use address blocklist | `urlSafety.ts` | always on. It is network security, a separate matter from content |
| Code and files from the sandbox | out | no separate classifier. The answer that describes them is screened like any other | `loop/runTurnLoop.ts` | not applicable |
| Stored conversations | at rest | none. Only decline verdicts (kind, label, ids) are logged, never the text | `db/safetyEvents.ts` | not applicable |

What the output screen does in detail:

- It holds each batch until it clears, so no unscreened text is shown while the answer streams. A
  declined answer is cut and replaced with the curated message.
- `OUTPUT_MODERATION` on a deployment with no classifier configured fails closed. A self-host edition
  without a classifier answers unscreened by its operator's choice (below).
- The crisis check never holds, cuts or rewrites an answer. On a hit the answer stays, a crisis card shows
  beneath it, and later turns in that conversation are refused. If its endpoint fails, it lets the
  answer through. With the flag on, the text of every finished English or French answer goes to that
  endpoint, never the person's own messages (`web/config/env-manifest.mjs`, `HF_TOKEN`).

## Known pictures and explicit pictures

- A child-tier block on a picture saved to My files quarantines the upload and triggers a Coop report.
  A known-CSAM hash match triggers a separate report (`reportCsamMatchToCoop`) without a rule tier.
  Neither report includes file bytes.
- Every picture, and every picture inside a PDF or Word file, goes through an optional scanner
  (`storage/csamScan.ts`). `CSAM_SCAN_PROVIDER` names it: `hma` (a hash-matching service you run, at
  `CSAM_SCAN_BASE_URL`) or `nsfwjs` (a local explicit-picture classifier that sends nothing outside the
  deployment).
- With no scanner configured, no check runs. Uploads are taken and each picture logs one line saying no
  hash check ran. With a scanner configured, an unreachable scanner fails closed (the file is refused and
  the turn's text is still answered), and a match or an explicit verdict refuses the upload.
- A half-configured scanner (a provider or token with no URL, or an unknown provider) refuses every upload.
- A self-host operator can set `CSAM_SCAN=off`. It is honoured only when `ALPHA_EDITION` is set and is
  not `hosted`, and then the operator owns detection and reporting.
- Attachments need the `multimodal` flag, which in turn needs this scan decision made
  (`flagKeys.ts`, `multimodal`).

## Hosted and self-hosted editions

- `ALPHA_EDITION=hosted` is required in production (`web/config/env-manifest.mjs`). Hosted builds fail
  closed on a missing classifier or a missing Coop configuration.
- `ALPHA_EDITION=selfhost` lets an operator run without Coop and without a text classifier. Each boot
  logs one warning saying so, and turns are answered unscreened (`guardGate.ts`, `selfHostWithoutScreen`;
  `moderation.ts`, `isSelfHostEdition`). A screen run on fewer than four CPUs logs a second warning,
  because most of its checks would miss their deadline (`SHIELDSTRAL_MIN_CPUS`).
- Self-host flag defaults are in `flagKeys.ts` (`selfHost`), and `ALPHA_FLAGS` overrides them.

## Reading a declined turn

- The decline copy does not say which layer declined. Several rules share one message
  (`ruleLabel.ts`, `resolveActionMessage`), and the same sentence appears whether the person's message was
  stopped or the answer was withheld. The stored `message.outputModeration` (`types/Message.ts`) tells
  them apart: when it is set, the model answered and the output screen withheld it.

## Internal screening endpoint

`POST /chat/api/safety/screen` runs the text screen for a caller that holds `SAFETY_SCREEN_TOKEN` and
returns the verdict. It reports nothing to Coop and writes nothing to the database. With the token unset
it answers 503. Nothing else in this repository calls it today.

## Not in this matrix

The answer-quality guards (`hedgeGuard.ts`, `nameGuard.ts`, `sourceGuard.ts`, `citationGuard.ts`,
`citationLabelGuard.ts`, `citationAudit.ts`) check grounding and honesty. They do no content moderation.
Prompt injection is handled structurally, with no classifier (`inputGate.ts` header).
