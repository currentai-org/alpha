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

`--web-first` runs each turn the way a live one goes when the search gate sends the message to the web
before round 1: the server's web search takes round 0, with stubbed pages that say nothing about the
person (no network, no cost). `--catalog-first` does the same with a search of our own catalog that
finds nothing.

Each trial sends its own fence, so a gateway that caches identical requests can't answer every trial with
one reply. The tables below were measured with one fence for all trials.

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

## With `list_chats` and `read_chat_window`

A signed-in turn with past-chat search on is offered two more tools (`src/lib/chat/server/rag/pastChatBrowse.ts`):
a dated list of the person's chats, and a numbered stretch of one chat, which becomes a numbered source the
answer cites. The runner offers whatever the native kit offers a signed-in turn, so the numbers below are
today's turn; the baseline above was measured before the two tools existed. Three trials, the same three
tool rounds a turn gets.

| Model | All | late | dated | spread | Fails: search miss / reading miss |
|-------|-----|------|-------|--------|-----------------------------------|
| Mistral Medium 3.5 | 74/90 (82%) | 22/30 | 27/30 | 25/30 | 9 / 7 |
| Mistral Large 3 | 63/90 (70%) | 17/30 | 24/30 | 22/30 | 24 / 3 |

Dated questions gain most, since the list gives each chat's weekday and date. Late ones gain once the
model reads a long chat's last messages, which `read_chat_window` does by default and its description
asks for before naming a final choice. Large 3 still often trusts the opening passage (5:30 per km,
16GB, Mochi) without reading on, and neither model searches for the Porto question, which never says
"earlier chat".

`e2e/scenarios/past-chat-late-revision.spec.ts` asks the ten late questions live (three in the develop run, all ten with `RECALL_LIVE_ALL=1`), against
the same history written into a fresh test account.

## Passages that say where they sit

A search passage now tells the model its place in its chat ("Message 1 of 36 in that chat."). When it
sits before the chat's last 20 messages, it adds that a later message may have changed it and asks the
model to read the chat's end with `read_chat_window` before saying what is current. The person's snippet
is unchanged. Three trials, `mistral-large-2610` and `mistral-medium-2604`, before and after:

| Mode | Model | All | late | dated | spread |
|------|-------|-----|------|-------|--------|
| no web | Large 2610 | 90/90 → 90/90 | 30 → 30 | 30 → 30 | 30 → 30 |
| no web | Medium 3.5 | 73/90 → 77/90 | 22 → 27 | 27 → 25 | 24 → 25 |
| web first | Large 2610 | 83/90 → 90/90 | 29 → 30 | 30 → 30 | 24 → 30 |
| web first | Medium 3.5 | 46/90 → 62/90 | 10 → 26 | 15 → 15 | 21 → 21 |

Where Medium still misses with the web first (28 of 90):

- **spread, no past-chat call (9):** with web results already in hand, it asks the person for the
  salary, the dog's weight or the flight times instead of searching their chats.
- **dated (15):** it works out "last Tuesday" as the wrong day in `list_chats`, or answers from a passage
  of the chat with the other date.
- **late (4):** it read too short a window (messages 34-36 of a revision at 31), or filtered `list_chats`
  by a title word the chat does not have.


## After an empty catalog search (`--catalog-first`, 2026-12-14)

The server's catalog search takes the first round and finds nothing. "Before" is the result that said only that
nothing was found; "after" is today's, which names the person's earlier chats as the next search. Three trials,
each with its own fence, so compare the two columns with each other and not with the tables above.

| Model | Before | After | Turns that never searched the chats |
|-------|--------|-------|-------------------------------------|
| `mistral-large-2512` | 52/90 | 69/90 | 27 → 0 |
| `mistral-large-2610` | 85/90 | 88/90 | 0 → 0 |
| `mistral-medium-2604` | 65/90 | 65/90 | 8 → 3 |

Every turn that never searched was wrong. On `mistral-medium-2604`, dated questions went from 18/30 to 14/30 and
the other two kinds from 47/60 to 51/60.
