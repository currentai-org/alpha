# Auto model routing: how it works

What "Auto" in the composer's model picker does. The code is in `web/src/lib/chat/routing/`; this guide
explains it and the code comments stay the source of truth for detail.

## In one paragraph

As someone types, the composer waits for a 350 ms pause (`DRAFT_DEBOUNCE_MS`) and classifies the draft
in the browser: which language (and dialect) it is in, how big the task is (S, M or L), and which skills
it will likely need. It then scores every catalog model on language support, intelligence and any skill
benchmark against what the draft needs, and the best-scoring model that the registry serves and is not
busy answers. The model is chosen per message. Mid-chat, the model that answered last carries on unless
another is clearly better. With the `clef-routing` flag off, nothing typed leaves the device to make this
decision. With it on, a longer pause also sends the draft to Clef, a hosted classifier whose read refines
the local one (below).

## Switches

| Switch | Effect | Default |
| --- | --- | --- |
| `auto-routing` flag | The Auto row in the model menu, the live read of the draft, and Auto resolving a new chat's model (`server/autoRoutingGate.ts`) | off; a self-host defaults it on |
| `clef-routing` flag | The hosted draft read. Needs `auto-routing` too (`server/clefRoutingGate.ts`) | off; a self-host defaults it on when `CLEF_BASE_URL` and `CLEF_API_KEY` are set |
| `auto-repick` flag | Auto picks again inside a turn its first choice did not answer (below) (`server/autoRepickGate.ts`) | off; a self-host defaults it on |
| `AUTO_LARGE_TASK_MODEL` | A self-hosted operator's model for tasks Auto grades large, used only when no catalogued model is served (`server/autoLargeTask.ts`, `routing/choice.ts`) | unset |
| `roles.languages` in `ALPHA_MODELS_FILE` | A self-hosted operator's model for a language. Auto sends a message in it there before scoring any model (`routing/languageModel.ts`) | none |

All three flags are in `server/flagKeys.ts`. With `auto-routing` off, a new chat starts on the model
chosen in settings, or the first model.

## What does the classifying

Routing runs on a classifier system: `classifier.ts` defines the contract (`DraftClassifier` produces a
`DraftAnalysis`), and any classifier can fill it. A local classifier always answers first, in the browser.

| Signal | What produces it | Where |
| --- | --- | --- |
| Language, unique scripts | Unicode script ranges (kana, Hangul, Thai and so on) | `heuristic.ts` |
| Language, short Latin-script text | Function-word hit counts per language. Spelling a language never uses rules it out, and shared words count for both languages that share them (Catalan and Spanish) | `heuristic.ts` (`WORDS`) |
| Language, rare and low-resource | The detector behind the "I can't answer reliably in X yet" notice: a cited word list plus trigram profiles for a few low-resource languages, loaded lazily in the browser | `server/textGeneration/languageFallback.ts` |
| Language, the long tail | [`franc`](https://github.com/wooorm/franc) (character n-grams, about 190 languages), loaded lazily. It is unreliable on short text, so its confidence is scaled by length (ignored under 12 characters, full weight at 90) and by its margin over the runner-up; on short text the function-word answer wins a disagreement | `localClassifier.ts` |
| Dialect or variety | Marker words (or, for Cantonese, characters) per variety, needing two or more hits: Swiss German, Valencian, Brazilian and European Portuguese, Rioplatense and other Spanish varieties, Egyptian Arabic, Cantonese | `dialects.ts` |
| Task size S, M, L | Structural signals (length, code, several questions or list items) plus a small multilingual cue-word list | `heuristic.ts` (`estimateDifficulty`) |
| Skills | Web search reuses the composer's recency and explicit-lookup detectors; research reuses the query-intent check; code, calculation and translation are shape checks; step-by-step thinking attaches to confident L tasks | `heuristic.ts` (`detectSkills`) |

Every decision carries a confidence between 0 and 1. The word lists and cue words are English- and
Europe-heavy, dialect markers are thin and S/M/L is a heuristic, so treat the local classifier as a
stand-in that Clef refines.

## Scoring

`router.ts` scores every catalog model, served or not, on a list of criteria (`criteria.ts`). Each
criterion has a 0 to 1 fit per model, a weight (how much it counts when it fully applies) and a relevance
for this draft (how sure the classifier is that it applies).

```
language fit      = the model's support for the detected tag, 0 to 1: its measured score rescaled
                    above chance; the lowest measured score in that language when this model was not
                    measured; else the hand-set estimate
intelligence fit  = sqrt(intelligence / strongest available model's intelligence),
                    minus 0.04 per point below the task's floor, clamped to 0 to 1
skill fit         = the model's score on that skill's benchmark (the median when it was not tested)

share             = weight x relevance, normalised so the shares sum to 1
total             = sum of share x fit, plus the continuity bonus, minus the capacity cost
```

| Criterion | Default weight | Relevance |
| --- | --- | --- |
| Language support | 7 | The language confidence; 0 for an unclear language |
| Intelligence | 3 | Always 1 |
| One per skill the benchmark table scores | 3 | That skill's detected confidence |

With a certain language, language counts 70% and intelligence 30%. As the language guess gets less sure,
intelligence takes over, and with an unclear language it decides alone. Task size works through the
intelligence fit (its floor), not through a weight.

| Parameter (`DEFAULT_ROUTING`) | Default | Meaning |
| --- | --- | --- |
| `target` | S 0, M 4, L 8 | Intelligence floor per task size, on the Artificial Analysis Intelligence Index. Nothing is lost above it. An unsure size is pulled toward M |
| `underCost` | 0.04 | Fit lost per point below the floor |
| `weights` | language 7, intelligence 3, skills 3 | Only the ratios matter |
| `continuity` | +0.06 | Bonus for the model that answered the previous turn (mid-chat only) |
| `capacityCost` | 0.15 | Taken from a model with a small requests-per-minute budget on a draft not confidently large, on a log scale against the roomiest served model. It spends a scarce model on the tasks that need it. A model with no known budget pays nothing |
| `languageMargin` | 0.10 | In a confidently detected language, a model measured more than this below the best measured available model is out of Auto's choice, even the one that answered last |
| `weakSupport` | about 0.67 | Below this support (rescaled), a confidently detected language counts as one the answering model is still learning, which shows the still-learning notice |
| `gapConfidence` | 0.55 | Language confidence needed before Auto names the language or reports a gap |

Rules that always hold (covered by `routing.spec.ts`):

- Auto only picks a model the registry serves (`page.data.models`) whose catalog entry is `live`. Stubs
  and in-progress models are scored but never chosen.
- Auto only picks a model with a row in `routing/data/benchmarks.json`. A served model without one is in
  the picker to choose by hand, and Auto never chooses it. If every served model lacks a row, Auto
  returns nothing and the caller keeps its default.
- A catalog entry can narrow Auto further with `autoPick` (`routing/catalog.ts`): `false` leaves it to
  manual choice, `'own-languages'` makes it a candidate only for its own languages, and `'large-tasks'`
  only for drafts graded L.
- A busy model (see "When a model is busy") drops out while any other model can answer. If every model is
  busy, Auto keeps its normal pick.
- When a better model exists but is not served, the explanation names it as unavailable.
- Language support is looked up in this order (`routing/benchmarks.ts`, `languageSupport`): the model's own
  measured score; its measured score for the parent language at a 0.9 discount (Valencian from Catalan,
  Swiss German from German); the lowest measured score any model has in that language, so an untested
  model is never pushed away for lack of a test and never outranks a tested one; the hand-set estimate in
  `benchmarks.json`, with the same parent discount; then the model's `defaultSupport`.

## Benchmark data

`routing/data/benchmarks.json` has a row per catalog model that Auto may route to. A row for an id the
catalog lacks fails `routing.spec.ts`.

```json
"model-id": { "intelligence": 4, "defaultSupport": 0.2, "languages": { "cat": 0.93 } }
```

`intelligence` is the Artificial Analysis Intelligence Index. The file's `source` names which rows are
measured, which use a base model's score and which are estimates, and its `status` is `placeholder`
while the language numbers are hand-set estimates rather than measurements. Language keys are ISO 639-3
codes with an optional variety subtag (`por-BR`, `spa-419`, `cat-valencia`); see `languages.ts`.

Measured language scores live in `routing/data/language-scores.json` (`languageScores.ts`): one raw 0 to 1
accuracy per model, language and benchmark, each pointing to a benchmark entry (name, version, run date,
questions, what it measures). Auto rescales a raw score above the benchmark's guessing floor before
weighing it (four-choice questions: `(raw - 0.25) / 0.75`), and people are shown the raw accuracy. A
measured score always wins over the estimate for the same language.

A skill benchmark needs no code: add `"skills": { "code": 0.82 }` (any `SkillId`: `web-search`, `code`,
`math`, `translation`, `research`, `reasoning`) to the models it covers. A `skill:code` criterion then
appears, weighs only on drafts the classifier thinks need code, and gives untested models the median.

## Adding a model

1. Add one row to `models` in `routing/catalog.ts` with `status: 'live'` and the `gatewayId` the gateway
   serves it under. Add its host to `MODEL_HOSTS`, and its maker or host to `orgs` if new. Leave a fact
   out rather than guess it.
2. Offer it in the picker. On a hosted deployment the picker is the per-site list in
   `web/config/picker.ts` (`PICKER_BEFORE_WITHDRAWALS`), changed by pull request. Off a hosted
   deployment (local dev, CI, a self-host) `MODEL_ALLOWLIST` or a model file (`ALPHA_MODELS_FILE`) names
   the ids. The model appears once the registry serves it, with no benchmark needed.
3. When there are numbers for it, add a row to `routing/data/benchmarks.json`. From then on Auto can route
   to it.

## Per-message model switching

- Before a chat starts, Auto's pick (or a manually chosen model) starts the conversation
  (`routing/choice.ts`, `resolveModel`). If the person sends before the 350 ms analysis finishes, the
  synchronous heuristic classifies the message instead.
- Mid-chat, the composer publishes its choice for the next message as `nextTurnModel`
  (`routing/state.ts`). Just before posting the turn, the conversation page PATCHes the conversation's
  model (`routes/chat/conversation/[id]/+page.svelte`, `applyTurnModel`), since the server runs every turn
  on the conversation's model. If the PATCH fails the message still sends on the old model.
- Every answer records the model that wrote it (`routerMetadata.model`), and the footer under it names it.
- When another model beats the last one even after the continuity bonus, Auto switches for that message.
  There is no separate toggle: Auto on means switching is on.
- To stay on a model, pick it. Mid-chat the picker lists the model that answered last above Auto, and a
  model picked by hand applies to the next message sent.

## When a model is busy

The server marks a model busy after repeated failures, and clears the mark when the model answers or a
background probe succeeds (`/chat/api/busy`). An open tab re-reads the marks every minute, and also marks a
model busy for ten minutes itself when a turn ends on a 429, a 404, a 5xx, or silence from that model
(`routing/busyHere.ts`, `routing/repick.ts`). Auto skips busy models while any other can answer.

With `auto-repick` on, a model Auto chose gives up after 20 seconds of silence instead of the longer
watchdog, and when an Auto turn fails that way before any text, the page runs Auto again without that
model and resends the question over the failed answer, with a note naming the model it replaced. A model
the person picked by hand is never re-picked.

## Language gaps and the dataset call-to-action

When the language is detected with confidence at or above `gapConfidence` and the answering model's
support is below `weakSupport`, the router reports a `gap`. While the draft stays in that language, the
composer shows a pill with the language's name, and its panel charts each served model's support against
the "dependable" line. The pill goes away once the draft is cleared or moves to a well-covered language.

## The hosted classifier: Clef

Clef answers typed questions about a piece of text, each with a calibrated confidence, and never writes
text: yes/no as a probability, one of several options, or a position on a scale. It runs on the router at
`CLEF_BASE_URL`, and `CLEF_MODEL` names the model.

**What Auto asks it** (`routing/clef.ts`, `clefQuestions`): the language, as a choice between every base
language with a benchmark row plus "other" (varieties and the low-resource languages stay with the local
detectors); the task size, as a score on S/M/L; and one yes/no per skill.

**How its read combines with the local one** (`mergeClef`):

| Part | Rule |
| --- | --- |
| Task size | Clef's most likely size |
| Skills | Clef's at probability 0.5 or more, plus any the local read was sure of (0.85 or more) |
| Language | The local read stands when it came from a script, the low-resource detector or a dialect marker, or when Clef says "other". Otherwise Clef's choice wins when its confidence is 0.4 or more (`CLEF_LANGUAGE_FLOOR`), because the local confidences are rough formulas, not probabilities. Dialect markers then apply on top |

**When it is asked** (`routing/remoteRead.ts`). The local read still lands after each pause. Clef is
asked far less often:

- only after a 900 ms pause (`REMOTE_IDLE_MS`), and only for a draft of 12 characters or more;
- one request at a time per composer. Typing while one is out queues the newest draft, and the drafts
  in between are never sent;
- not again for a small edit: a read stays valid while the draft shares 85% of its text and differs by at
  most 40 characters. Exact earlier drafts come from a 32-entry cache;
- never while a model is picked by hand;
- a 404 or 403 stops it for the page, and a 429 or three failures in a row pause it for a minute.

If the person sends before a read lands, the local read routes the message.

**Server side.** `POST /chat/api/routing/classify` (`{ text }`, answered with the verdict) requires a
signed-in or guest session, holds the key, sends at most the first 1,500 characters to Clef
(`CLEF_MAX_CHARS`), refuses a draft over 8,000 characters with 413, times out after 4 s, logs only the
draft's length, and allows 30 reads per session per minute (in memory, per instance). It answers 404
unless both `auto-routing` and `clef-routing` are on (`routes/chat/api/routing/classify/+server.ts`,
`server/clefClassify.ts`).

**Configuration.** `CLEF_BASE_URL`, `CLEF_API_KEY` and `CLEF_MODEL` are config. With the flag on and
either of the first two missing, the server logs a misconfiguration and Auto keeps the local read.

**Privacy copy moves with the flag.** With it on, the picker's caption, the routing lab and the Private
panel say the draft is sent. Copy that says the draft stays on the device is true only while the flag is
off, so change it before turning the flag on.

**Adding another hosted classifier.** One file per classifier: its question set, parser and merge (as
`clef.ts`), a server route that holds its key, and a flag. Pass `{ read, merge, active }` as `remote` to
`useDraftAnalysis`. The router only reads `DraftAnalysis`, so nothing downstream changes.

## The routing lab

Settings, Model routing (`routes/chat/settings/(nav)/routing`) is a developer tool, open on a local dev
server or to an admin. Type or pick a sample message, see what was detected and every model's score, and:

- override the language or task size to test the router on its own;
- set the previous turn's model to test continuity;
- treat every live catalog model as served;
- edit any score or scoring parameter inline. The edits are stored per device, and Auto in that device's
  composer uses them.

Unit tests are in `routing/routing.spec.ts` (detection, dialects, S/M/L, skills, the franc and low-resource
tiers, benchmark parsing, routing, gaps, continuity and `resolveModel`) and the neighbouring `*.spec.ts`
files.

## File map

| File | Role |
| --- | --- |
| `routing/classifier.ts` | The classifier contract: `DraftClassifier`, `DraftAnalysis` and its parts |
| `routing/heuristic.ts` | The synchronous heuristic classifier (script, words, S/M/L, skills) |
| `routing/localClassifier.ts` | The browser classifier: heuristic, then low-resource detector, then `franc` |
| `routing/dialects.ts`, `routing/languages.ts` | Variety markers; language tags, names and parent languages |
| `routing/benchmarks.ts`, `routing/data/benchmarks.json` | The benchmark table, its validator, and `languageSupport` |
| `routing/languageScores.ts`, `routing/data/language-scores.json` | Measured language scores, rescaling, the fallback for unmeasured models |
| `routing/criteria.ts` | The criteria Auto weighs, their weights, relevance and shares |
| `routing/router.ts` | Scoring, capacity cost, language margin, explanation, gaps, continuity |
| `routing/choice.ts` | The Auto-or-manual preference; `resolveModel` for a new chat |
| `routing/state.ts` | Lab overrides, `nextTurnModel`, language-gap state |
| `routing/busyHere.ts`, `routing/repick.ts` | Busy marks and the re-pick after a failed turn |
| `routing/draftAnalysis.svelte.ts` | Debounced classification for a component, with an optional hosted refiner |
| `routing/clef.ts`, `routing/remoteRead.ts` | Clef's question set, parser and merge; when to ask a hosted classifier |
| `server/clefRoutingGate.ts`, `server/clefClassify.ts` | The `clef-routing` flag and config; the call to Clef and its rate limit |
| `components/provenance/ChatComposerFrame.svelte` | The picker, language pill and panel |
