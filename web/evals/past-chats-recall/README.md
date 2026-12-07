# Past-chat recall

Thirty questions about one made-up person's earlier chats, answered through the same system prompt,
tool kit and `search_past_chats` a signed-in turn uses. The history in `corpus.ts` was written for
this eval and holds no real account's chats. It has 74 chats: ten long ones (36 messages), the
chats the questions need, and twenty on other subjects that share some of their words.

| Kind | Questions | What makes it hard |
|------|-----------|--------------------|
| late | 10 | The answer revises a value stated at the start of the same long chat, 30 messages earlier. |
| dated | 10 | Two or three chats on one topic disagree; the question picks one by its date ("last Tuesday", "yesterday"). |
| spread | 10 | The answer needs a fact from each of two chats. |

Grading is a string match on each question's gold spellings (`grade` in `corpus.ts`), so a run needs
no judge model. The runner also records whether the answer reached the model: every chat the
question needs came back from a search or a read, and for late and dated questions the gold value was
in what came back. A spread answer is computed from two chats and is written in neither, so there the
chats alone count. That splits a failed answer into a search miss (the answer never reached the model)
and a reading miss (it did, and the model got it wrong).

## Running it

With `MISTRAL_CHAT_BASE_URL` and `MISTRAL_CHAT_API_KEY` set, and `MISTRAL_CHAT_MODEL_MAP` when the host
names the models differently:

```sh
pnpm eval:past-chats --trials 3
```

`--models` takes our model ids, comma-separated (default `mistral-medium-2604,mistral-large-2512`), and
`--only` a list of question ids. Each request is cached on disk under `--out` (default
`web/.cache/past-chats-recall`), so a rerun pays only for requests that changed. A
self-hoster can point `MISTRAL_CHAT_BASE_URL` at any OpenAI-compatible host serving those ids.

The full run is 180 turns and takes about two minutes at concurrency 3.

## Baseline: one keyword search (2026-12-06)

Today's search: BM25 over the last 200 chats, top 4 passages, at most 2 per chat. Three trials per
question at temperature 0.

| Model | All | late | dated | spread | Fails: search miss / reading miss |
|-------|-----|------|-------|--------|-----------------------------------|
| Mistral Medium 3.5 (`mistral-medium-2604`, the default) | 57/90 (63%) | 16/30 | 15/30 | 26/30 | 24 / 9 |
| Mistral Large 3 (`mistral-large-2512`) | 52/90 (58%) | 12/30 | 16/30 | 24/30 | 32 / 6 |

What the failures show:

- **late:** the search returns the chat's opening, where the old value sits, and the revision 30
  messages later never ranks in the top two passages for that chat. Both models then state the old
  value ("5:30 per km", "Mochi", "16GB") as current.
- **dated:** a passage carries its chat's title and text but no date, so the model cannot tell last
  Tuesday's newsletter chat from the one two weeks before. When the right passage is among those
  returned, the model still picks between them at random (the reading misses).
- **spread:** mostly answered. The misses are questions that never say "earlier chat" (the Porto
  connection), where the model asks for the times instead of searching.
- Large 3 twice invented a quote that no passage held (a "Calacatta Nuovo" quartz countertop, a
  move on "Friday, 11 December").

## With `list_chats` and `read_chat_window` (2026-12-06)

`--variant browse` offers `pastChatBrowseKit` (`src/lib/chat/server/rag/pastChatBrowse.ts`) beside
the search: a dated list of the person's chats, and a numbered stretch of one chat. Same 30 questions,
three trials, the same three tool rounds a turn gets.

| Model | All | late | dated | spread | Fails: search miss / reading miss |
|-------|-----|------|-------|--------|-----------------------------------|
| Mistral Medium 3.5 | 63/90 (70%) | 17/30 | 21/30 | 25/30 | 19 / 8 |
| Mistral Large 3 | 62/90 (69%) | 18/30 | 22/30 | 22/30 | 23 / 5 |

Both models gain on dated questions, where the list gives each chat's weekday and date, and on late
ones once `read_chat_window`'s description says a later message can revise what search returned. A
first version without that sentence scored 61 and 57: the models trusted the opening passage and
rarely read on. Spread questions lose one or two, since reading spends a round the second search needed.
