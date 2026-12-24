# Run Alpha from the published image

`compose.yaml` here runs Alpha from a prebuilt image, so your machine builds nothing. It starts the
app, Postgres, people's files on this machine's disk and web search with sources (SearXNG and a CPU reranker), and
sends turns to one OpenAI-compatible model provider you name. It needs a 2 GB machine, 2 CPUs and
about 10 GB of disk.
To run a small model on the same machine with no provider at all, or to build from source, use
`../selfhost/` instead.

## Set up and run

You need Docker with Compose v2.20 or newer (v2.24 for two web processes), `openssl`, and a key from
a model provider whose API ends in `/v1`:

```sh
cd deploy
./setup.sh
echo "ALPHA_ADMIN_EMAILS=you@example.org" >> .env   # your own address: the first admin
docker compose pull
docker compose up -d --wait
SMOKE_CHAT_PATH= SMOKE_SIGN_IN=1 ./smoke.sh   # creates that account and sends one turn
```

The smoke test asks for a password. Or open http://localhost:3000 and create the account there.

`setup.sh` asks three things first: what may leave this machine, which accounts you already have, and
whether you will pay a provider. A fourth decides uploads. The answer offered first turns them on with every
picture checked on this machine by an explicit-image screen (the `image-screen` service, nsfwjs, under the
`screen` profile): an explicit picture is refused, and so is any upload when the screen cannot answer, but it
holds no known-CSAM hash bank. The others are off, on with no CSAM scan (you then own detecting and reporting
it), or on and checked by a hash-matching scanner you run. With no terminal to ask on and no
`ALPHA_UPLOADS`, uploads stay off, and `.env` says so. Then it reads this machine's CPUs and memory, which only rule choices on
this machine in or out, and recommends one choice per piece from [`features.json`](features.json): what
it costs, where your data goes, and what is lost for each piece it leaves off or that doesn't fit. Accept
it, or press `c` to choose each piece. It writes `.env` with fresh random secrets and never overwrites one.
It also asks your provider for its model list, and says so when the provider refuses the key.
When it can't read the machine's size, it assumes 2 CPUs and 2 GB.

The presets are saved answers to those questions, with `ALPHA_PRESET` (generated from `features.json`):

<!-- presets-table:begin -->
| Preset | Fits | What may leave | Accounts | Pays | What it sets up | Running at |
| --- | --- | --- | --- | --- | --- | --- |
| `laptop-offline` | 4 CPUs, 6 GB | nothing | none | no | the 1.5B model on this machine (the `local` profile), no web search | not yet |
| `box-provider` | 2 CPUs, 2 GB | turns and searches | asked | yes | your provider for chat, SearXNG and the reranker here, Shieldstral where it fits | [box-provider.selfhost.aipotluck.org](https://box-provider.selfhost.aipotluck.org) |
| `my-cloud` | 2 CPUs, 2 GB | turns and searches | your model server, Postgres and bucket | yes | those three, whose details it asks for, with SearXNG and the reranker here | not yet |
<!-- presets-table:end -->

The chat providers it knows:

| Account | Base URL | Models it allows | Key from |
| --- | --- | --- | --- |
| `mistral` | `https://api.mistral.ai/v1` | `mistral-large-2512`, `mistral-small-2603` (open weight) | console.mistral.ai |
| `own-model-server` | yours, asked for | the ids you give, or every model its `GET /models` lists | your provider |

Every answer can come from the environment, so a script can run it, for example
`ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_API_KEY=... ./setup.sh`, or for any OpenAI-compatible
endpoint `ALPHA_PRESET=box-provider ALPHA_KEYS=own-model-server ALPHA_BASE_URL=https://.../v1 ALPHA_API_KEY=... ALPHA_MODELS=<id>,<id> ./setup.sh`. The variables are listed at the
top of `setup.sh`: `ALPHA_LEAVE`, `ALPHA_KEYS`, `ALPHA_PAY`, `ALPHA_PICK` (your own choice for a piece, as
`safety=shieldstral,search=off`), and the details of each account. The older `ALPHA_PROVIDER=mistral` still
works. An empty key is sent as `Bearer none`, which a keyless server ignores. Named models from a server of your own get the tool loop (the sandbox, long tasks, calculate) only when marked as calling tools: `setup.sh` asks, defaulting to yes (`ALPHA_MODELS_TOOLS`), and writes `config/models.json` marking them. Side calls (a title, whether to search, a query's spelling) run on `TASK_MODEL`, which `setup.sh` sets to the first Mistral Small the list names, since a reasoning model can spend a side call's few tokens thinking and return nothing; with none listed, set it to a fast model you offer (`ALPHA_TASK_MODEL`). To run two web processes from
the start, add the two lines from "More than one web process" below before the first `up`.

With nothing allowed to leave, `setup.sh` writes `SEARCH_LOCAL_ONLY=true`: a searched turn asks no public
engine and none of the built-in sources (Wikipedia, Wikinews, arXiv, OpenAlex, Hugging Face), and a pasted
link is fetched directly. This stack bundles no local Wikipedia archive, so such a turn finds no web results
unless you point `KIWIX_URL` at one.

OpenAlex, the built-in source for academic papers, answers about 100 searches a day from one address without
a key, then refuses until midnight UTC while the other sources answer. Set `OPENALEX_API_KEY` in `.env` to a
free key from [openalex.org](https://openalex.org) (Settings, "API key") to raise that tenfold.

A changed value in `.env` takes effect on the next `docker compose up -d`, which recreates the services
it changes.

Every start first asks the provider whether it takes `OPENAI_API_KEY`. If it refuses the key, `docker compose up`
stops with `service "model-key-check" didn't complete successfully`, and `docker compose logs model-key-check`
says what to change. A provider that can't be reached doesn't stop the start.

Open http://localhost:3000. The app listens on 127.0.0.1 only. Before anyone else uses it, put a
TLS proxy in front, set `PUBLIC_ORIGIN` to its https origin (which makes every cookie Secure), and tell web
where to find each visitor's address ([Behind a proxy](#behind-a-proxy)).

Every variable in `.env` reaches web and the worker, so each setting `../selfhost/README.md`,
"Configuration", describes works here too, including `ALPHA_FLAGS`, `ALPHA_OPEN_SIGNUP`, `ALPHA_ADMIN_EMAILS`,
`MCP_OAUTH_CLIENTS` and the `GOOGLE_CONNECT_*` keys. `deploy/env-parity.test.sh` fails when one doesn't.

To make yourself the first admin on a stack already running, add `ALPHA_ADMIN_EMAILS=you@example.org` to
`.env`, run `docker compose up -d`, and sign in (or sign up) with that address: the account gets the admin role as it
signs in, with no SQL. `../selfhost/README.md`, "Sign-in", says when an address counts.

## Sign in with your organisation's login

Keycloak, Authentik, Cognito, Entra or any OpenID Connect provider, set from `.env` alone:

1. At your provider, register a confidential client with the redirect URI
   `<PUBLIC_ORIGIN>/chat/api/auth/callback/org-oidc`. The path keeps its `/chat` prefix on this
   build too.
2. In `.env`, set `OIDC_ISSUER` (the issuer URL, or its `/.well-known/openid-configuration` URL),
   `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`. `OIDC_PROVIDER_NAME` names the button (default `SSO`) and
   `OIDC_SCOPES` sets the scopes (default `openid email profile`).
3. `docker compose up -d`. The sign-in page shows a button with that name.

To let your provider decide who is an admin, add `OIDC_ADMIN_ROLES` (the group or role values that mean
admin) and, if the claim isn't called `roles`, `OIDC_ROLES_CLAIM` (`groups`, for example). Each sign-in
then sets the admin role from the claim, so taking someone out of the group removes admin at their next
sign-in. An address on `ALPHA_ADMIN_EMAILS` stays an admin regardless. `../selfhost/README.md`, "Sign-in",
has the details.

The issuer must be `https`. Plain `http` is accepted only on localhost, and inside this stack's
containers a provider on another host or service is never localhost, so put your provider behind TLS
too. An Open WebUI install's names work as they are: `OPENID_PROVIDER_URL` with `OAUTH_CLIENT_ID`,
`OAUTH_CLIENT_SECRET`, `OAUTH_PROVIDER_NAME` and `OAUTH_SCOPES`; where both are set, the `OIDC_*` names
win. `../selfhost/README.md`, "Configuration", has the details.

The provider may start after web. Web logs that it could not reach it, keeps the button and every
other sign-in method, and fetches the provider's discovery document again on the next click, so the
first sign-in once the provider is up works with no restart. A click while it is still down shows an
error on the sign-in page.

## Web search with sources

A turn that searches the web cites a page only once a reranker has scored it as relevant to the
question; with no reranker the search still runs and the answer has no sources. `setup.sh` turns on the
`search` and `rerank` profiles (`COMPOSE_PROFILES=search,rerank` in `.env`): SearXNG searches the open
web with no key, and bge-reranker-v2-m3 (Apache-2.0) scores pages on CPU. Its GGUF, about 640 MB, downloads on the first start.
On fewer than 4 cores `setup.sh` gives it 6 documents of 300 characters a search, otherwise 12 of 400,
so it fits `RERANK_TIMEOUT_MS` (10 s). `ALPHA_SEARCH=off ./setup.sh` leaves both out.

To score pages somewhere other than this machine, drop `rerank` from `COMPOSE_PROFILES` and point the
reranker elsewhere, keeping `RERANK_MODEL=BAAI/bge-reranker-v2-m3`:

- Hugging Face's serverless inference, with your token: `RERANK_KIND=hf` and `RERANK_HF_TOKEN=hf_...`.
  Page text then goes to Hugging Face.
- A text-embeddings-inference endpoint of your own: `RERANK_ENDPOINT_URL=https://...` and
  `RERANK_ENDPOINT_TOKEN=...`. Remove `RERANK_SCORES=logits`, since TEI returns 0-1 scores.

Neither needs the small-box sizes, so remove `RERANK_MAX_DOCS` and `RERANK_DOC_CHARS` too.

## Answer from your own data

With the `data` choice, chat answers questions about your community's own tables: a tree survey, a repair
café log, a budget. It runs [Datasette](https://datasette.io) with
[datasette-mcp](https://github.com/datasette/datasette-mcp) (both Apache-2.0) from a published, signed image,
unpublished on the compose network, serving every SQLite `.db` file in `./data` read-only. A turn gets three
tools: list the databases, read a database's tables and columns, and run one `SELECT` (at most 100 rows back).
Anything other than a `SELECT` is refused, and no file in `./data` is written. Your data leaves this machine
only as the rows a query returns, sent to your model provider with the question. It rides Datasette 1.0a47, a
prerelease, since datasette-mcp needs Datasette 1.0.

Only signed-in people's turns can query it, as for any server in `MCP_SERVERS` (`../selfhost/README.md`, "MCP
servers you name"): a guest's turn is offered no Datasette tool. With `DATASETTE_GUESTS=true` in `.env`, anyone who can open the chat, guests included, can ask about any table in
`./data`, and X-ray shows them the rows that came back. Set it only when everything in `./data` may be read by
anyone who can reach the chat: a tree survey, yes; a member list or a budget with names in it, no.

`setup.sh` leaves it off unless you choose it: `c` at its prompt, or `ALPHA_PICK=data=local`. It then adds
`data` to `COMPOSE_PROFILES`, writes `DATASETTE_MCP_URL=http://datasette:8001/-/mcp` and makes `./data`. On a
stack set up without it, add those two lines to `.env` and make the folder yourself.

Put your data in `./data` as a CSV named `town.csv` (a spreadsheet saves as one). The block below makes it a
SQLite table, `records` in `data/town.db`, with [sqlite-utils](https://sqlite-utils.datasette.io), which the
Datasette image carries, and starts Datasette on it. A `.db` file you already have needs no conversion: put it
in `./data` and skip the `run` line. To try it first with an invented street-tree survey, so an answer naming
one of its trees can only have come from the file:

```sh
cp ../selfhost/datasette/example/street-trees.csv data/town.csv
cp ../selfhost/datasette/example/metadata.json data/
```

Then, from `deploy/`:

<!-- data-recipe:start -->
```sh
docker compose run --rm --no-deps --user "$(id -u):$(id -g)" -v "$PWD/data:/work" \
  --entrypoint sqlite-utils datasette insert /work/town.db records /work/town.csv --csv
docker compose up -d --wait
docker compose up -d --wait --force-recreate datasette
```
<!-- data-recipe:end -->

Signed in, ask in plain words, such as "Which tree was planted on Quillfeather Lane in 2019?" for the example. X-ray,
under the message box, shows each answer's query under Step by step, with the SQL it ran and the rows that
came back. Datasette reads the folder when it starts, so run the last line again after adding or changing a
file. Say where the data came from and who may use it in `data/metadata.json`, as the example does.
`DATASETTE_DIR` in `.env` serves another folder. To use a Datasette you already run, with datasette-mcp
installed, set `DATASETTE_MCP_URL` to its `/-/mcp` address and leave the profile off.

Our CI runs `setup.sh` with this choice, then the block above on the example survey with a mock model, and
asks the tree question in a browser. It then runs the block on a different CSV and asks about that file.

## A safety screen

Out of the box no classifier screens a turn: the boot log says `SELF-HOST, NO SCREEN` and every turn
reaches the model unscreened. You own screening. Two classifiers screen every turn once named:

- **Qwen3Guard and Shieldstral on this machine.** Qwen3Guard-Gen-0.6B answers most rules in one call,
  and Mistral's Shieldstral-1.0-3B (both Apache-2.0) answers the eight it cannot, on CPU: the `safety`
  and `qwen3guard` profiles, which `setup.sh` turns on together. They need 4 CPUs and 6 GB; under 8 GB
  `setup.sh` gives Shieldstral two slots (`SHIELDSTRAL_SLOTS=2`). An EPYC 7763 box of that size screens
  everyday prose in 4 to 18 s for one line and 17 to 19 s for 250 characters. The screen holds a message for
  at most 25 s. That box needs 33 s for 500 characters, so those are stopped, and 20 to 31 s for the first
  message after a start, so that one sometimes is. 4 CPUs with no GPU fit short messages only, under about 500 characters even on a fast
  CPU; to rely on the screen in production, use more CPUs or a GPU, and with a GPU set
  `SAFETY_SCREEN_MAX_WAIT_S=100` in `.env` so a long paste can finish
  (`../selfhost/README.md`, "Long messages and long chats"). On 2 CPUs
  checks miss their deadline and turns go on unscreened.
  Each such turn writes a `SCREEN TIMED OUT` line to the web log; `SAFETY_SCREEN_ON_TIMEOUT=decline` in
  `.env` refuses it instead (unset, it is answered).
  Each classifier keeps up to 256 MiB of past prompts, so a long chat is not read again from the start;
  on a bigger box, raise it with `GUARD_PROMPT_CACHE_MIB` in `.env`.
  `../selfhost/README.md`, "A safety screen", says which rules fail closed when it runs out of time. By
  hand, in `.env`: `COMPOSE_PROFILES=search,rerank,safety,qwen3guard`,
  `GUARD_SHADOW_URL=http://shieldstral:8080` and `QWEN3GUARD_URL=http://qwen3guard:8080`. A stack set up
  with Shieldstral alone gets Qwen3Guard from `update.sh` once it starts healthy; with
  `SAFETY_SCREEN=shieldstral` in `.env` it stays on Shieldstral alone.
- **An endpoint you run.** `GUARD_SHADOW_URL` takes any OpenAI-compatible server that serves
  `mistralai/Shieldstral-1.0-3B` (vLLM on a GPU, for example), with `HF_TOKEN` as its bearer key. Set
  `HF_TOKEN` even for a keyless server: unset, the screen sends `OPENAI_API_KEY`, your provider's key. Or
  Zentropi's S1 for text only: `ZENTROPI_S1_ENDPOINT_URL` and `HF_TOKEN`. No public provider serves
  either model today.

The server deletes expired guest data itself, once a day, with no cron: `../selfhost/README.md`
("Expired guest data") says what goes and how to confirm a run with `docker compose logs web`.

The image is `ghcr.io/currentai-org/alpha`, for linux/amd64 and linux/arm64. `compose.yaml` pins a
release tag (`0.3.0-preview.51`). <!-- x-release-please-version --> Other tags: `X.Y.Z` and `X.Y` for each release, `stable` for the newest
release, `main` and `sha-<commit>` when a maintainer runs the workflow by hand on main. There is no
`latest`. Pre-release tags (`X.Y.Z-preview.N`, `-rc.N`) publish only their own tag, never `X.Y` or `stable`.
Releases are semver tags (`vX.Y.Z` in git, `X.Y.Z` on the image), never date tags. `main` is the
edge build for testing: pin a release tag or a digest, not `main`.

This file never builds, so what runs is always the pulled image. To run your own changes, use
`../selfhost/`, which builds from this checkout under its own tag (about 6 GB of RAM once).

## More than one web process

One web process runs on one core and fills it at about 1,500 turns a minute, about 200 users in the load harness with answers of production's mean length (`SIZING.md`).
`compose.two-web.yaml` adds a second process and a proxy in front of both, on the same port. It needs
Compose v2.24 or newer. Set `PG_POOL_MAX=10` in `.env`, and `COMPOSE_FILE` so every later `pull`, `up`,
`logs` and `down` uses both files:

```sh
echo 'PG_POOL_MAX=10' >> .env
echo 'COMPOSE_FILE=compose.yaml:compose.two-web.yaml' >> .env
docker compose pull
docker compose up -d
```

A `migrate` service applies the database migrations once, before either process starts. It should show
`Exited (0)` in `docker compose ps -a`, and its log ends with
`[db-migrate] done — the database is at the journal's head.` Each web process still runs the same step
as it starts and logs the same line, having found nothing to apply. The proxy names the process that answered
in an `X-Served-By` header, so this shows both addresses:

```sh
for _ in 1 2 3 4; do curl -sI http://localhost:3000/healthcheck | grep -i x-served-by; done
```

`replicas` in `compose.two-web.yaml` sets the count. Stay under about nine processes at `PG_POOL_MAX=10`,
since stock Postgres allows 100 connections.

## Behind a proxy

Every connection then comes from the proxy, so web would count all your visitors as one person in its
per-address limits: new guests, messages, sign-in codes, uploads. Add these to `.env` and run `docker compose up -d`:

```
ADDRESS_HEADER=X-Forwarded-For
XFF_DEPTH=1
```

`XFF_DEPTH` is how many proxies stand in front of web. The proxy must send `X-Forwarded-For`: Caddy does on
its own, and nginx needs `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. With no proxy, leave
both unset: anyone could then write an address of their choice into that header. If the header arrives while
`ADDRESS_HEADER` is unset, web logs one `[address]` warning. CI's `deploy-public-service` job sends guests from
two addresses through a proxy and checks that each gets a limit of its own.

## Before you invite people

- **Keep your own database password.** The database is reachable only from the stack's own network. `setup.sh`
  writes a random `POSTGRES_PASSWORD` (and `MONEY_CAP_DB_PASSWORD` for the gateways' databases); a `.env` written
  by hand without one gets `alpha`. Postgres reads it only at the first start, and changing `.env` later locks the
  app out. Don't attach services of your own to that network.
- **Keep `.env` and the backups to yourself.** `setup.sh` makes `.env` readable by you alone. If you wrote it by hand
  on a host other people log in to, run `chmod 600 .env`. `backup.sh` keeps `backups/` and every file in it to its
  owner.
- **Deleted chats stay in older backups.** When someone deletes a chat or their account, copies stay in each backup
  until you delete it or it ages out. With restic's default schedule that takes up to a year. Tell people so, or keep
  fewer backups with `RESTIC_FORGET`.
- **Give Alpha a hostname of its own.** Don't run a site you don't control on another port of that host or on a
  neighbouring subdomain.
- **Plan for long documents.** Web reads uploaded documents itself, so chat can slow for everyone while it works
  through a large one. On a busy stack, run [more than one web process](#more-than-one-web-process).
- **Upgrades bring new scripts too.** `update.sh` checks the image's signature. The compose file and scripts come from
  the release's git tag, so to read them before they run, [upgrade by hand](#upgrade).

## Guest chat

Guest chat is off: a visitor who isn't signed in is sent to sign-in and gets no guest session. To let
anyone chat without an account, add `AUTOMATIC_LOGIN=false` to `.env` and restart web. Before you open it
to the public, put these in front of the stack:

- [A safety screen](#a-safety-screen) on each turn. When it runs out of time on a short message, the turn is
  declined if a child-safety check went unanswered, and otherwise answered without the checks that did. CI's
  `deploy-screen-and-cap` job shows both, on a stack with the spending cap below.
- [A spending cap per person](#a-spending-cap-per-person), so one guest can't spend your whole budget.
- An edge proxy with a per-address limit on new sessions, since a guest can drop their cookie and start
  again. CI's `deploy-public-service` job runs this shape: an nginx edge in front of web, and Otari between
  web and the model (`.github/public-service.compose.yaml`).
- The image screen (the `image-screen` service) if guests may upload pictures.
- gVisor, if the stack runs the code sandbox (the `sandbox` profile). A public stack's sandbox refuses to
  start on Docker's default runtime, since guests' code would run on the host's own kernel. Install gVisor as
  [../selfhost/README.md](../selfhost/README.md), "Private and public stacks", says, and add
  `AGENT_SANDBOX_RUNTIME=runsc` to `.env`. The same holds when open sign-up, a mailer, or a Google, GitHub or
  Hugging Face login lets strangers make an account.

## Share a chat by link

A signed-in person can share a chat: "Share chat" in its menu makes a read-only link to the chat as it
stands, and they can stop sharing there or in Settings, "Data & privacy". While guest chat is off, as
shipped, the link opens only for people who can sign in to your Alpha; a signed-out member signs in first
and lands on the chat. With `AUTOMATIC_LOGIN=false` it opens for anyone who has it.

A link stops working 30 days after it was made or last updated, and the dialog shows the date. Change that
with `SHARE_LINK_DAYS` in `.env` and restart the stack; `0` means links never expire. The new number applies to links
already made too. To turn sharing off, set `ALPHA_FLAGS=-share-links`: the menu row goes, and existing links
stop opening.

## Message limits

Each session, a guest's cookie or a signed-in session, may send `RATE_LIMIT` messages in any 60 seconds
(20 by default), across all its conversations. One address may send `RATE_LIMIT_IP_MULTIPLIER` times
that. Every send counts,
a refused one too. A send past the limit gets HTTP 429 with a JSON body whose `message` the chat shows,
for example `Too many messages: this chat allows 5 a minute. Send will work again in a moment.`, and
`retryAfterSeconds`. The counts live in Postgres, so they hold across web processes.

A visitor who drops their cookie starts a new guest session, and with it a new allowance, so one address
may start only `GUEST_SESSIONS_PER_HOUR_PER_IP` new guest sessions in an hour (600 by default, 0 is no
limit). A guest who keeps their cookie never meets it. People at an event share the venue's address, and
each starts a session on arrival, so for an event with more than a few hundred people behind one address,
raise it in `.env` and restart web: `GUEST_SESSIONS_PER_HOUR_PER_IP=3000` covers a large room with room for
reloads. A refused request gets HTTP 429 with the wait in `Retry-After`.

Long tasks have a daily token budget per account on top of that: `LONG_TASK_TOKENS_PER_DAY` in
`web/config/usageLimits.ts`, with a higher one for a team account (`STAFF_TIER`, same file). It is a
committed constant, not an environment variable; that file gives the number and the measurement behind it,
along with every other usage limit. With the day's
budget spent, a new long task is not queued, a running one answers with what it has instead of starting
another round, and the chat says when the budget comes back. Ordinary chat turns never count against it.

One account may also have only `LONG_TASKS_UNFINISHED_PER_ACCOUNT` long tasks (2) queued or running at
once, across all its conversations (a task parked on a card holds no worker slot and is not counted), the same for a team account. The token budget counts
only rounds already run, so without it one account could queue a task in many conversations and hold both
worker slots (`WORKER_LONG_TASK_CONCURRENCY`) before spending a token. Past it, the chat says to ask again
once one finishes.

To cap what one task spends in money, set `LONG_TASK_USD_PER_TASK` (dollars) and price your model in
`MODEL_PRICES_USD_PER_M`, a JSON object of input and output dollars per million tokens keyed by model id, such
as `'{"your-model-id": {"input": 0.4, "output": 2}}'` with your provider's own rates. The task meter then
shows the spend, and a task that reaches the limit stops calling tools and tells the person it reached its
spending limit. On a model with no price the limit cannot be counted, so only the token budget bounds the task.
The count is per run of a task: a task parked on a card starts counting again when it resumes.

## A spending cap per person

The limits above count messages and tokens, not money. For a hard cap on what each person can spend in a
period, turn on the `money-cap` profile: [Otari](https://github.com/mozilla-ai/otari) (Apache-2.0) runs
between Alpha and your provider, with its own Postgres, and refuses a person's model calls once they have
spent their budget. Alpha then tells them the budget is used up and the UTC time it resets at. Add to `.env`:

```sh
COMPOSE_PROFILES=money-cap            # beside any profiles already listed
OPENAI_BASE_URL=http://money-cap:8000/api/v1
OPENAI_API_KEY=<openssl rand -hex 32> # at least 50 characters; the same value as MONEY_CAP_ALPHA_KEY
MODEL_GATEWAY_SENDS_USER=true         # each person's id reaches Otari as `user`
MONEY_CAP_ALPHA_KEY=<the same key>
MONEY_CAP_PROVIDER_KEY=<your Mistral API key>
MONEY_CAP_USD=5                       # dollars per person per period
MONEY_CAP_RESET=calendar_month        # or calendar_week, calendar_day
OTARI_MASTER_KEY=<openssl rand -hex 32>
OTARI_PROVIDER_USER_IDENTIFIER_KEY=<openssl rand -hex 32>
```

then `docker compose up -d`. `otari.yml` routes setup.sh's two Mistral models; for another provider or other
models, change its `providers` and `aliases` to match `MODEL_ALLOWLIST`. Otari prices known models from its
bundled catalogue and refuses a model it has no price for rather than serve it outside the cap; add a
`pricing` entry to `otari.yml` for one it does not know. Each person is counted by their account id, or a
guest by their session, so a guest who clears their cookies starts a new budget: cap guests further with
`RATE_LIMIT` above. Before each call Otari holds the call's worst case, its input plus the full output
allowance, so keep `MONEY_CAP_USD` well above one long answer's price (a few cents on Mistral Large): a
request that costs more than the whole cap is refused at once. Alpha then tells the person the cap has no
room for the request, and web logs `money-cap-no-room` for you. `docker compose logs
money-cap` shows each refusal. A workspace admin sees what each member has spent this period, and how many
tokens, on the workspace page; Alpha reads it from Otari with the key it already holds.

A person brought over from Open WebUI (`pnpm import:open-webui`) is counted by their Open WebUI user id
instead, so a gateway that already counted them there keeps their budget. That includes someone who already
had an Alpha account the import matched on email: from that run on, the gateway counts them under the new id,
and what they spent under their account id stays there. The import's report lists each such account on a
`gateway id: <old> -> <new>` line; carry the person's spend or budget over in Otari or LiteLLM if they should
not start the period afresh.

The `money-cap-litellm` profile does the same job with the [LiteLLM proxy](https://github.com/BerriAI/litellm)
(MIT outside its `enterprise/` directory) in place of Otari. Use one profile or the other, never both. Its
`.env` lines:

```sh
COMPOSE_PROFILES=money-cap-litellm
OPENAI_BASE_URL=http://money-cap-litellm:4000/v1
OPENAI_API_KEY=sk-<a long random key> # LiteLLM keys start with sk-; the same value as MONEY_CAP_ALPHA_KEY
MODEL_GATEWAY_SENDS_USER=true
MONEY_CAP_ALPHA_KEY=sk-<the same key>
MONEY_CAP_PROVIDER_KEY=<your Mistral API key>
MONEY_CAP_USD=5
MONEY_CAP_LITELLM_PERIOD=30d          # a duration: 1d, 7d, 30d
LITELLM_MASTER_KEY=sk-<openssl rand -hex 32>
```

`litellm.yml` routes setup.sh's two Mistral models; add a `model_list` entry for each other model, whatever
its provider. LiteLLM keeps its budgets in its database, so `money-cap-litellm-init` writes the per-person
budget and Alpha's key there on each `up`. It names no reset time when it refuses a person, so Alpha says the
budget is used up without saying when it resets. A person's spend reaches the check on LiteLLM's next write to
its database, every 10 seconds by default, so a quick burst can run a little past the cap.

## Without a browser

`smoke.sh` is a worked example of a turn over HTTP. Both stacks serve the chat at the root, so run it as
`SMOKE_CHAT_PATH= SMOKE_SIGN_IN=1 ./smoke.sh` to sign in first, or without `SMOKE_SIGN_IN` where
guests may chat. `GET /api/models` lists the model ids. `POST /conversation` with `{"model": "<id>"}`
starts a conversation and returns its `conversationId`, and `POST /conversation/<id>` with a multipart
`data` field (`{"inputs": "...", "id": "<the parent message's id, or a new one for a first turn>", "is_retry": false, "newMessageIds": {"assistant":
"<another new id>"}}`) sends a message and streams the answer as one JSON object a line, ending in a
`finalAnswer`. Add `"webSearchMode": "auto"` to let the turn search the web; without it, it never searches. Keep the cookies between requests: they are the session. `POST /conversation/<id>/stop-generating` is Stop; the stream ends
with a `finalAnswer` that has `"interrupted": true`. `GET /api/conversation/<id>` reads the conversation
back, with each saved message. Send an `Origin` header naming this host, as `smoke.sh` does.

## Verify the image

`.github/workflows/image.yml` builds every image in this repository's CI. It signs each one with
[cosign](https://github.com/sigstore/cosign) keyless signing and records a build provenance
attestation. Check both before you run a new tag:

<!-- x-release-please-start-version -->

```sh
cosign verify ghcr.io/currentai-org/alpha:0.3.0-preview.51 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity https://github.com/currentai-org/alpha/.github/workflows/image.yml@refs/tags/v0.3.0-preview.51

gh attestation verify oci://ghcr.io/currentai-org/alpha:0.3.0-preview.51 --repo currentai-org/alpha
```

The first command passes only if the signature came from that workflow in this repository, run for a
version tag or for main. The second checks the provenance: which commit and which workflow run built
the image. Each platform image also carries an SPDX SBOM:

```sh
docker buildx imagetools inspect ghcr.io/currentai-org/alpha:0.3.0-preview.51 --format '{{ json .SBOM }}'
```

<!-- x-release-please-end -->

To pin what you verified exactly, set `ALPHA_IMAGE=ghcr.io/currentai-org/alpha@sha256:<digest>` in
`.env`. `cosign verify` prints the digest.

### Verify a release download

Each GitHub release carries the tag's source tarball, an SPDX SBOM of that source, `SHA256SUMS` over
both, and `SHA256SUMS.sigstore.json`, a keyless signature of `SHA256SUMS` made by the release workflow.
Check a download before you unpack it:

<!-- x-release-please-start-version -->

```sh
gh release download v0.3.0-preview.51 --repo currentai-org/alpha
cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json \
  --certificate-identity https://github.com/currentai-org/alpha/.github/workflows/github-release.yml@refs/tags/v0.3.0-preview.51 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum -c SHA256SUMS
```

<!-- x-release-please-end -->

The first check passes only if `SHA256SUMS` was signed by that workflow for that tag; the second checks
each file against it.

## When a service crashes

Every long-running service has `restart: unless-stopped`, so after a crash, an out-of-memory kill or a reboot
Docker starts it again by itself, as long as the Docker daemon starts at boot. A service that still runs but
fails its healthcheck is restarted too: the `heal` service ([deunhealth](https://github.com/qdm12/deunhealth),
MIT) restarts any container that turns `unhealthy` and carries the `deunhealth.restart.on.unhealthy` label
(`x-heal` at the top of `compose.yaml`). The database, the model and search servers, the sandbox and its
proxy, Datasette, the image screen and the worker carry it. web does not: its healthcheck also fails while
the model provider is down, and a restart would only take the pages down. `heal` reaches Docker only through
`heal-proxy`, a sockguard whose policy (`../selfhost/sockguard-heal.yaml`) allows listing containers, reading
events and a restart, and nothing else. `docker compose logs heal` names each restart, and
`docker compose stop heal` pauses it until the next `up -d`.

Every image of another project this file pulls is pinned by digest, Postgres (`postgres:17-alpine@sha256:...`)
included; Alpha's own images follow the release tag, and `./update.sh` pins the digest it verified.
Dependabot opens a pull request when a pinned tag's image changes, Postgres within its major only, and the
next release's `compose.yaml` carries the merged pin, which `./update.sh` checks out. A `*_IMAGE` setting in
`.env`, `POSTGRES_IMAGE` for one, replaces a default.

Each container's log is Docker's json-file, capped at five files of 20 MB. Set `LOG_MAX_SIZE` (one file,
`50m` say) or `LOG_MAX_FILE` (how many) in `.env`, then `docker compose up -d` recreates each container with
the new cap.

## Alerts

Set `ALERT_URL` in `.env` to a URL that takes a plain-text POST (an ntfy topic, a Healthchecks `/fail`
URL, a webhook). `update.sh` posts each failure to it, a rollback included, and
`docker compose --profile monitor up -d` adds Gatus, which posts when web's `/healthcheck` fails twice in
a row and again when it answers. Its checks are in `gatus.yaml`. `../selfhost/README.md`, "Alerts", has
the details and what neither can see.

## Back up and restore

`../selfhost/backup.sh` backs this stack up too. Run it from here:

```sh
ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh
```

It writes `backups/<UTC time>/` here, with `db.sql.gz`, a `pg_dump` of the database taken while the app
serves, and `local-files.tar.gz`, the volume that holds people's files. It stops `web` and `worker` for the
seconds the volume copy takes. Keep `.env` and `keys/` apart from the backups: `CONTRIBUTION_IP_PEPPER`,
`BETTER_AUTH_SECRET` and `RESTIC_PASSWORD` live only in `.env`, and the sealing master key only in `keys/`.

To send every backup off this machine, install restic, set `RESTIC_REPOSITORY` and `RESTIC_PASSWORD` in
`.env`, and install the timers, which back up nightly and restore the newest snapshot into a throwaway
stack weekly, posting any failure to `ALERT_URL`:

```sh
sudo ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh --install-timer
```

`../selfhost/README.md` ("Off this machine") has the settings, what each timer checks and the restore from
the repository alone.

To restore, start a fresh stack and load the backup into it:

```sh
docker compose down -v      # deletes the db and file volumes
docker compose up -d --wait
ALPHA_COMPOSE_DIR=. ../selfhost/restore.sh backups/<UTC time>
```

`../selfhost/README.md` ("Back up and restore") says what `restore.sh` checks. The self-host CI's
`backup-deploy` job runs these commands on every pull request, and two conversations, an uploaded document
and the per-address hashes must come back unchanged.

## Files in S3

People's files are kept in the `local-files` volume unless `.env` says otherwise. To keep them in a bucket
of your own (S3, R2, B2 or any S3-compatible store), set `CUSTODIAL_STORAGE_BACKEND=s3`,
`CUSTODIAL_S3_ENDPOINT`, `CUSTODIAL_S3_BUCKET` and `CUSTODIAL_S3_REGION`, and `FILES_ACCESS_KEY` and
`FILES_SECRET_KEY` to its keys. `setup.sh` writes these when you choose the bucket. To move files already in the volume, fill in those settings
but leave `CUSTODIAL_STORAGE_BACKEND` at `local`, then run `ALPHA_COMPOSE_DIR=. ../selfhost/move-files.sh`: it
copies them with rclone, checks every one, and only then writes `CUSTODIAL_STORAGE_BACKEND=s3`
(`../selfhost/README.md`, "Files volume to an S3 bucket").

## Upgrade

The app applies database migrations when it starts, and only forward: starting an older image does not
undo them. Back up first, every time.

1. Read the release notes for each version between yours and the new one. They name every database
   migration and every breaking configuration change in it.
2. Back up the database and people's files: `ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh` writes
   `backups/<UTC time>/` here, with `db.sql.gz` and `local-files.tar.gz`. It stops `web` and `worker` for
   the seconds the volume copy takes.
3. Verify the new tag as above. Then move this checkout to it with `git fetch --tags && git checkout v<version>`,
   because a release can add services and settings to `compose.yaml`, and set the image in `.env`:
   `ALPHA_IMAGE=ghcr.io/currentai-org/alpha:<version>`.
4. `docker compose pull && docker compose up -d`.
5. `SMOKE_CHAT_PATH= SMOKE_SIGN_IN=1 ./smoke.sh` signs in with your admin account's password and sends one turn to the upgraded stack. With a mailer
   set up there is no password sign-in, so sign in in the browser and ask a question there.

To roll back, check out the old tag, set `ALPHA_IMAGE` back to it and restore the backup from step 2 into a fresh
stack. Anything written after that backup is lost:

```sh
docker compose down -v      # deletes the db and file volumes
docker compose up -d --wait
ALPHA_COMPOSE_DIR=. ../selfhost/restore.sh backups/<the backup from step 2>
```

Keep `.env` and `keys/` safe apart from the backups: `BETTER_AUTH_SECRET` signs every session,
`keys/master.json` opens every sealed file (the `master-key` service writes it on the first start, and
`down -v` leaves it), and `../selfhost/README.md` ("What to keep safe") lists what each piece protects.

**If `COMPOSE_PROFILES` in `.env` names `agent`:** that profile is now `sandbox`. After the upgrade, run
`./update.sh` once, which renames it and starts the sandbox, or change `agent` to `sandbox` there yourself
and run `docker compose up -d --remove-orphans`. Until you do, chat's code tools have no sandbox. An
unattended updater renames it on its next run, within the hour.

**If guests chat on your stack, or strangers can make an account, and it runs the sandbox:** from this
release the sandbox refuses to start on Docker's default runtime there, and chat's code tools are off until
it runs under gVisor. Web and chat keep working. Install gVisor and add `AGENT_SANDBOX_RUNTIME=runsc` to
`.env`, as [Guest chat](#guest-chat) says, then run `docker compose up -d`.

**If `COMPOSE_PROFILES` in `.env` names `money-cap`:** Otari now needs `MONEY_CAP_ALPHA_KEY` to be at least 50
characters. When it is shorter, the `money-cap` service stops with a message naming it, `docker compose up
--wait` reports it failed, and chat gets no answers until it runs. Before upgrading, make a new key with `openssl rand -hex 32`, put it in `.env` as both
`MONEY_CAP_ALPHA_KEY` and `OPENAI_API_KEY`, then upgrade as above.

**From a preview whose `.env` has no `CUSTODIAL_STORAGE_BACKEND` line:** local disk is now the default. If
`.env` says `BUNDLED_FILES=0` (a bucket of your own), add `CUSTODIAL_STORAGE_BACKEND=s3` before `up -d`, or
the app starts on an empty `local-files` volume. Otherwise people's files were in the bundled SeaweedFS,
which is gone: they stay in the `files` volume.

### Upgrade by itself

`./update.sh` runs the steps above unattended. It reads the newest release tag, verifies that tag's
image with cosign as "Verify the image" says, and pulls it while the old release still serves. Then it
stops everything but the database, backs up, and starts the new release by digest, so the site is down
for the minutes that takes. Only web's own `/chat/api/version` decides whether the new release came
up; another service still downloading a model does not count against it. If web has not reported the
new version within ten minutes, the new release may already have migrated the database, so the old
release comes back on the backup: the database volume is emptied and restored, the other backed-up
volumes are restored in place, and model caches are left alone. Nothing wrote after the backup, so
nothing is lost. The failed release is skipped until a newer one is tagged. If even the rollback does
not come up, the stack stays stopped and the restore commands are printed. A good update keeps the
newest three backups (`ALPHA_UPDATE_KEEP_BACKUPS`) and two Alpha images, the new release's and the one
before it, so going back a release needs no download; older `ghcr.io/currentai-org/alpha` images are
removed, and no other image is touched. On a host that built the sandbox image, build cache unused for 72
hours goes too (`ALPHA_UPDATE_BUILD_CACHE_HOURS`, `0` keeps it). Before it changes anything it needs 3 GB
free for the new image (`ALPHA_UPDATE_MIN_FREE_GB`): short of that it removes old Alpha images first, and
if that is not enough it stops with the old release serving and says what to free. Each step is
recorded in `.update-state` before it starts, so a run cut off by a reboot or a full disk is finished or
undone by the next one. Before it changes anything it prints what each release up to the new one asks of an
operator, from the new tag's `CHANGELOG.md`: the paragraph under each version and its breaking changes. It
updates all the same, so on the timer they are in `journalctl -u alpha-update`; `--check` shows them first.

```sh
sudo ./update.sh --install-timer   # every hour, as the checkout's owner; journalctl -u alpha-update shows each run
./update.sh --check                # only say what it would do
```

A members-only stack (guest chat off, the default since 0.3.0-preview.31) on 0.3.0-preview.37 or earlier
cannot update itself: its running app sends `update.sh`'s version check to sign-in, so each run stops with
"nothing answers". Upgrade it once by hand, as "Upgrade" above says, to 0.3.0-preview.38 or later;
`update.sh` works from then on.

On a release from before `update.sh` existed, copy it into `deploy/` from the repository's main
branch first; it keeps itself there across checkouts. It takes only X.Y.Z releases unless `.env` sets
`ALPHA_UPDATE_CHANNEL=preview`. It refuses when `DATABASE_URL` names a Postgres outside this stack,
because its backup cannot hold that database, and when tracked files have local changes, which a
checkout would refuse or overwrite. The timer runs as whoever owns the checkout, who must be in the
`docker` group. Nothing outside the host can reach in: it pulls.

Every release pull request proves this script moves hosts to the release before its tag is cut: the
`Self-host update.sh` workflow runs it, unmodified, from the newest release and from the oldest that ships
it (v0.3.0-preview.12), with and without the agent profile, on a stack holding a guest's and an account's
conversation, and fails unless it reports serving the new release with both conversations intact.
