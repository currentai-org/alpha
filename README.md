# Alpha

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/currentai-org/alpha/badge)](https://scorecard.dev/viewer/?uri=github.com/currentai-org/alpha)

**Maintenance after 0.3.0.** 0.3.0 is Alpha's last feature release. After it, Alpha gets security fixes only,
shipped as 0.3.x patch releases: no new features, and no fixes for bugs that aren't security holes. Report a
vulnerability as [`SECURITY.md`](SECURITY.md) says. To take Alpha further, fork it;
[`GOVERNANCE.md`](GOVERNANCE.md) covers forking.

Alpha is an open-source chat app that answers with open models, cites its sources, and shows how each
answer was made. You can run it on your own machine, in your own cloud account, or with a model provider
you trust. It is the code that serves [alpha.aipotluck.org](https://alpha.aipotluck.org), part of
[AI Potluck](https://aipotluck.org).

Each answer records its provenance: the organisation that made the model, the host that ran it, and every
hop the request took. The maker and the host are often different organisations, so Alpha records both.

The app is SvelteKit, forked from Hugging Face's [chat-ui](https://github.com/huggingface/chat-ui). A
separate Python service runs the code chat writes, in a sandbox of each conversation's own.

These terms appear throughout the code and this page:

- A **lane** is one route to a model: the main gateway, Hugging Face's router, or Mistral's API.
- **Auto** is the model-picker option that chooses a model for each message.
- The **X-ray** is the panel that shows how an answer was produced. It opens from the pill under the
  composer.

## Run Alpha on your machine

To self-host Alpha, start here. To run it from its signed, prebuilt image, you need one model provider's key. The stack in `deploy/`
starts the app, Postgres, a file store, and web search with cited sources (SearXNG and a small reranker on
CPU).

You need:

- git, `openssl`, and Docker with Compose v2.20 or newer, run by a user who may use `docker`
- 2 CPUs, a 2 GB machine (which leaves about 1.4 GB free) and about 10 GB of free disk
- a key from an OpenAI-compatible model provider

`setup.sh` names one provider, [Mistral](https://console.mistral.ai) (open-weight models). Any other
OpenAI-compatible endpoint works too, such as vLLM, Ollama, LiteLLM, or Hugging Face's router.

<!-- tier1-walk:start -->
```sh
git clone --branch v0.3.0-preview.50 https://github.com/currentai-org/alpha.git  # x-release-please-version
cd alpha/deploy
./setup.sh
echo "ALPHA_ADMIN_EMAILS=you@example.org" >> .env  # your own address: the first admin
docker compose pull
docker compose up -d --wait
```
<!-- tier1-walk:end -->

`setup.sh` asks what may leave this machine, which accounts you have, whether you will pay, and whether
people may upload pictures and files. It then
recommends one choice per piece, generates the secrets, and writes `.env`. `up --wait` returns once every
service is healthy. In CI, on 2 CPUs and 2 GB, these commands reach a cited answer in under a minute, with
a peak of 1.4 to 1.7 GB. On a fresh machine the `pull` downloads the images first, which takes a
few minutes more.

Open http://localhost:3000 and create an account with the address you put in `ALPHA_ADMIN_EMAILS`, giving
the setup code `setup.sh` printed (`./first-sign-up-code.sh` prints it again). It is the admin account, so
/admin opens for it. Sign-up closes after that first account, and nobody chats
without one. [`deploy/README.md`](deploy/README.md#guest-chat) says how to let guests in.

To check the install without a browser, send one turn that searches the web first. The command asks for
a password, signs in with it (or creates the account, if you haven't yet), and prints the answer and its
first source. It needs `curl` and `jq`:

<!-- tier1-walk-answer:start -->
```sh
SMOKE_CHAT_PATH= SMOKE_WEB_SEARCH=always SMOKE_SIGN_IN=1 ./smoke.sh
```
<!-- tier1-walk-answer:end -->

[`deploy/README.md`](deploy/README.md) covers TLS, a safety screen, more than one web process, backups,
verifying the image with `cosign`, and upgrades.

### Start from a preset

A preset answers the three questions for you, so `setup.sh` can run without a terminal. Set
`ALPHA_PRESET` to `laptop-offline`, `box-provider` or `my-cloud`:

```sh
ALPHA_PRESET=box-provider ALPHA_KEYS=mistral ALPHA_API_KEY=... ./setup.sh
```

For another OpenAI-compatible endpoint, name it as your own model server. `setup.sh` lists the models
it serves:

```sh
ALPHA_PRESET=box-provider ALPHA_KEYS=own-model-server ALPHA_BASE_URL=https://your-server/v1 ALPHA_API_KEY=... ./setup.sh
```

`laptop-offline` sends nothing off the machine and runs the 1.5B model locally. `box-provider` sends turns
to your provider. `my-cloud` uses your own model server, Postgres and bucket. `deploy/README.md` has the
presets table, and the top of `setup.sh` lists every variable it reads.

What each preset needs, and what leaves the machine (generated from
[`deploy/features.json`](deploy/features.json)):

<!-- preset-levels:begin -->
CPU and RAM come from the preset's `box` in `deploy/features.json`, an entry in its `boxes` (the `fits` field, measured by the named job in `.github/workflows/selfhost.yml`). Public demo says whether the preset runs in public; the presets table in [`deploy/README.md`](deploy/README.md) links its host.

| Preset | CPU and RAM | Accounts and services | What leaves the machine | Pays | Public demo |
| --- | --- | --- | --- | --- | --- |
| `laptop-offline` | 4 CPUs, 6 GB (`tier1-local`) | none | nothing | no | none yet |
| `box-provider` | 2 CPUs, 2 GB (`tier1-walk`) | one chat account, asked for by `setup.sh`: Mistral (La Plateforme) or your OpenAI-compatible server (vLLM, Ollama, LiteLLM); turns go to it | turns and searches | yes | running |
| `my-cloud` | 2 CPUs, 2 GB (`tier1-walk`) | an OpenAI-compatible model server of your own (its URL and key): turns go to your server; a Postgres database of your own (its URL): accounts and conversations go to that database; an S3-compatible bucket (endpoint, bucket, region, access key): people's files go to that bucket, encrypted per owner | turns and searches | yes | none yet |
<!-- preset-levels:end -->

### Choose where each piece runs

Each piece takes its own URL and key, so each one runs on this machine, in your own cloud account, or at
a provider, independently of the others. `setup.sh` recommends a choice per piece from
[`deploy/features.json`](deploy/features.json), which also generates this table:

<!-- features-table:begin -->
The base, the app, postgres and the file store, needs 0.5 GB, 2 CPUs and about 10 GB of disk (`tier1-safety`). Each choice below adds what its column says; a number names the CI job in `.github/workflows/selfhost.yml` that measures it.

| Piece | Where | Choice | Reached by | Adds here | Needs | Costs | Your data | Openness | Set by |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Chat model** | off | | | | | | required | | |
| | a provider | Mistral (La Plateforme) | an OpenAI-compatible /v1 API | nothing here | a Mistral API key (console.mistral.ai) | per token, at Mistral's prices | turns go to Mistral | open weight (Large 3 and Small 4, Apache-2.0) | `setup.sh` |
| | your cloud | Your OpenAI-compatible server (vLLM, Ollama, LiteLLM) | an OpenAI-compatible /v1 API | nothing here | an OpenAI-compatible model server of your own (its URL and key) | your cloud's bill for the machine | turns go to your server | whatever model you serve | `setup.sh` |
| | this machine | Qwen2.5 1.5B on CPU (llama.cpp) | an OpenAI-compatible /v1 API | 3.2 GB, 2 CPUs (`tier1-local`) | nothing | none | stays on this machine; the model downloads once from Hugging Face. Slower and weaker than a hosted model: a first answer takes 22 to 56 s on 2 CPUs. | open weight (Apache-2.0) | `setup.sh` |
| **Database** | off | | | | | | required | | |
| | this machine | Bundled Postgres 17 | the Postgres wire protocol | in the base | nothing | none | accounts and conversations stay on this machine | open source (PostgreSQL licence) | `setup.sh` |
| | your cloud | Postgres in your cloud account (RDS, Cloud SQL) or a hosted one (Neon) | the Postgres wire protocol | nothing here | a Postgres database of your own (its URL) | your provider's bill | accounts and conversations go to that database | open source (PostgreSQL licence) | `setup.sh` |
| **Files** | off | | | | | | required | | |
| | this machine | This machine's disk (the local-files volume) | nothing over the network: it is part of the app | in the base | nothing | none | people's files stay on this machine, encrypted per owner | nothing to run | `setup.sh` |
| | your cloud | An S3-compatible bucket (S3, R2, B2) | the S3 API | nothing here | an S3-compatible bucket (endpoint, bucket, region, access key) | your provider's storage bill | people's files go to that bucket, encrypted per owner | the provider's service | `setup.sh` |
| **Uploads and the CSAM scan** | off | | | | | | No pictures, audio or files in chat, and My files is off. setup.sh writes MULTIMODAL_ENABLED=false unless you choose otherwise. | | |
| | this machine | Uploads checked on this machine by an explicit-image screen (nsfwjs on CPU), amd64 and arm64; it holds no known-CSAM hash bank | the service's own HTTP API | 0.2 GB, 1 CPUs (unmeasured) | nothing | none | each uploaded picture is classified on this machine and an explicit one is refused; an upload is refused when the screen cannot answer | open source and open weight (nsfwjs-docker and nsfwjs, MIT) | `setup.sh` |
| | your cloud | Uploads checked by a hash-matching scanner you run (HMA, Meta's Hasher-Matcher-Actioner) | the service's own HTTP API | nothing here | a hash-matching CSAM scanner you run (HMA) and its hash banks | your cloud's bill | each uploaded picture goes to your scanner, which refuses the upload when it cannot answer | open source (ThreatExchange HMA, BSD); the hash banks come from whoever grants them | `setup.sh` |
| | this machine | Uploads with no CSAM scan (CSAM_SCAN=off) | nothing over the network: it is part of the app | in the base | nothing | none | uploads stay on this machine unchecked, each picture logs a line saying so, and you own detecting and reporting CSAM | nothing to run | `setup.sh` |
| **Web search** | off | | | | | | A searched turn asks only the built-in sources (Wikipedia, Wikinews, arXiv, OpenAlex, Hugging Face), which are outside this machine; turn search off in the composer to stop that, or choose local only. | | |
| | this machine | SearXNG | the service's own HTTP API | 0.1 GB (`tier1-safety`) | nothing | none | search queries go to the public search engines SearXNG asks | open source (AGPL-3.0) | `setup.sh` |
| | your cloud | Firecrawl you run | the service's own HTTP API | nothing here | a Firecrawl you run | your cloud's bill | queries and fetched pages pass through your Firecrawl | open source (AGPL-3.0) | `FIRECRAWL_BASE_URL`, `FIRECRAWL_API_KEY` |
| | a provider | Firecrawl, hosted | the service's own HTTP API | nothing here | a Firecrawl API key | Firecrawl's plans | queries and fetched pages go to Firecrawl | open source service (AGPL-3.0), run by Firecrawl | `FIRECRAWL_API_KEY` |
| | this machine | Local only (SEARCH_LOCAL_ONLY=true) | nothing over the network: it is part of the app | in the base | nothing | none | nothing leaves: no public engine or built-in source is asked, and a pasted link is fetched directly; a searched turn finds web results only in a local Wikipedia archive (KIWIX_URL), which this stack does not bundle | open source (this repository) | `setup.sh` |
| **Search sources (reranker)** | off | | | | | | Searched answers cite no sources. | | |
| | this machine | bge-reranker-v2-m3 on CPU (llama.cpp) | the service's own HTTP API | 0.2 GB (`tier1-safety`) | nothing | none | page text stays on this machine. On fewer than 4 CPUs setup.sh scores 6 pages of 300 characters a search, not 12 of 400, to stay inside RERANK_TIMEOUT_MS. | open weight (Apache-2.0) | `setup.sh` |
| | your cloud | A text-embeddings-inference endpoint you run | the service's own HTTP API | nothing here | a text-embeddings-inference endpoint you run | your cloud's bill | page text goes to your endpoint | open source (Apache-2.0) | `RERANK_ENDPOINT_URL`, `RERANK_ENDPOINT_TOKEN` (deploy/`README`.md) |
| | a provider | Hugging Face serverless inference | the service's own HTTP API | nothing here | a Hugging Face token | Hugging Face's inference pricing | page text goes to Hugging Face | open weight (Apache-2.0) | `setup.sh` |
| **Safety screen** | off | | | | | | Turns go unscreened, and the boot log says SELF-HOST, NO SCREEN. | | |
| | this machine | Qwen3Guard-Gen-0.6B paired with Shieldstral-1.0-3B on CPU (llama.cpp) | an OpenAI-compatible /v1 API | 6 GB, 4 CPUs (`tier1-safety`) | nothing | none | turns stay on this machine. On 2 CPUs the classifier misses its 20 s deadline and the turn goes on unscreened; in 4 GB it is killed for memory. | open weight (Apache-2.0), a community GGUF | `setup.sh` |
| | your cloud | Shieldstral or Zentropi S1 on a GPU server you run (vLLM) | an OpenAI-compatible /v1 API | nothing here | a GPU server you run for the screen | your cloud's GPU bill | turns go to your endpoint | open weight | `GUARD_SHADOW_URL` and `HF_TOKEN`, or `ZENTROPI_S1_ENDPOINT_URL` (deploy/`README`.md) |
| | a provider | none | | | | | No public provider serves Shieldstral or S1 today. | | |
| **Document search (RAG embedder)** | off | | | | | | Answers don't search the built-in catalog or the documents an editor uploads. | | |
| | this machine | multilingual MiniLM on CPU (text-embeddings-inference), amd64 and arm64; searches the built-in catalog and documents an editor uploads, not files attached in chat | the service's own HTTP API | 1.6 GB, 2 CPUs (`tier1-rag`) | nothing | none | document text stays on this machine | open weight (Apache-2.0) | `setup.sh`, if chosen |
| | your cloud | An embeddings endpoint you run | the service's own HTTP API | nothing here | an embeddings endpoint you run | your cloud's bill | document text goes to your endpoint | whatever model you serve | selfhost/ (`RAG_ENABLED`, `RAG_EMBEDDING_ENDPOINT_URL`, `RAG_EMBEDDING_MODEL`) |
| | a provider | none | | | | | A hosted embedder has not been checked. | | |
| **Your own data (Datasette)** | off | | | | | | Chat can't answer from a table of your own (a survey, a log, a budget). | | |
| | this machine | Datasette with datasette-mcp, serving the SQLite files in ./data read-only; a turn may list them, read a schema and run one SELECT | an MCP server | 0.1 GB (`tier1-deploy-data`) | nothing | none | your files stay on this machine; the rows a query returns go to your model provider with the question | open source (Datasette and datasette-mcp, Apache-2.0) | `setup.sh`, if chosen |
| | your cloud | A Datasette you already run, with datasette-mcp installed | an MCP server | nothing here | nothing | your cloud's bill | the rows a query returns go from your Datasette to this machine | open source (Apache-2.0) | `DATASETTE_MCP_URL` (its /-/mcp address) |
| **Sign-in mail** | off | | | | | | People sign in with email and password, and the address is never checked. | | |
| | your cloud | Your SMTP server, or any provider's SMTP relay | SMTP | nothing here | an SMTP server or relay | your mail provider's bill | sign-in addresses and codes go to that mail server | the mail server you pick | `SMTP_URL`, `SMTP_FROM` |
| | this machine | none | | | | | Mail from this machine itself is not set up; the first account owns the install and sign-up closes. | | |
| **Code sandbox** | off | | | | | | Chat can't run code or read or write files. | | |
| | this machine | The sandbox service, with a container per conversation on this machine's Docker | the service's own HTTP API | 1 GB, 1 CPUs (`tier1-agent`) | nothing | none | code and the files it writes stay in a sandbox on this machine | open source | `setup.sh`, if chosen |
| | your cloud | The sandbox service with self-hosted E2B in your cloud | the service's own HTTP API | nothing here | self-hosted E2B | your cloud's bill | code and its files go to your sandbox hosts | open source (E2B, Apache-2.0) | `SANDBOX_URL`, `AGENT_SERVICE_TOKEN` (sandbox/) |
| | a provider | none | | | | | A hosted sandbox has not been checked. | | |
| **Read-aloud** | off | | | | | | Answers have no read-aloud button. | | |
| | this machine | Kokoro-82M on CPU (Kokoro-FastAPI), the speech profile | an OpenAI-compatible /v1 API | 1.2 GB, 1 CPUs (`tier1-read-aloud`) | nothing | none | answer text stays on this machine | open weight (Kokoro, Apache-2.0) | `COMPOSE_PROFILES` with speech, `READ_ALOUD_BASE_URL`=http://speech:8880/v1, `READ_ALOUD_MODEL`=kokoro |
| | this machine | An OpenAI-compatible speech server you run (Kokoro) | an OpenAI-compatible /v1 API | unmeasured | a speech server you run | none | answer text stays on the machine it runs on | open weight (Kokoro, Apache-2.0) | `READ_ALOUD_BASE_URL` |
| | a provider | A provider's OpenAI-compatible speech endpoint | an OpenAI-compatible /v1 API | nothing here | a speech provider key | that provider's prices | answer text goes to that provider | whatever model it serves | `READ_ALOUD_BASE_URL`, `READ_ALOUD_API_KEY` |
| **Dictation (speech to text)** | off | | | | | | The composer has no mic button. | | |
| | this machine | Whisper base on CPU (faster-whisper in whisper-asr-webservice), the dictation profile; amd64 and arm64 | an OpenAI-compatible /v1 API | 0.5 GB, 1 CPUs (`tier1-dictation-arm64`) | nothing | none | each recording stays on this machine | open weight (Whisper, MIT) | `COMPOSE_PROFILES` with dictation, `TRANSCRIPTION_API`=openai, `TRANSCRIPTION_BASE_URL`=http://transcribe:9000/v1, `TRANSCRIPTION_MODEL`=whisper-1 |
| | a provider | Whisper on Hugging Face's inference router | an OpenAI-compatible /v1 API | nothing here | a Hugging Face token | Hugging Face's prices | each recording goes to Hugging Face | open weight (Whisper, MIT) | `TRANSCRIPTION_MODEL` and `HF_TOKEN` (`TRANSCRIPTION_BASE_URL` for another host) |
| **Connect Google** | off | | | | | | Settings → Connectors has no Connect Google, and no turn reads anyone's Google account. | | |
| | this machine | Read-only Gmail, Calendar and Drive through google_workspace_mcp, with your own Google OAuth client | an MCP server | unmeasured | a Google OAuth client of your own (console.cloud.google.com) | none | a person who connects their account has their mail, calendar and files read from Google into their turns; the connector stores nothing | open source (google_workspace_mcp, MIT) over Google's APIs | selfhost/ (--profile google, `GOOGLE_CONNECT_CLIENT_ID`, `GOOGLE_CONNECT_CLIENT_SECRET`) |
| **MCP servers** | off | | | | | | No MCP server is set up for everyone, and guests get none; a signed-in person can still add one in Settings → Connectors. | | |
| | your cloud | MCP servers you name in MCP_SERVERS, and ones a signed-in person adds in Settings → Connectors | an MCP server | nothing here | nothing | whatever each server charges | a turn's tool arguments go to that server; a tool not marked read-only and closed-world runs only after the person allows it; a guest's turn gets a configured server only when its entry says "guests": true | whatever each server is | `MCP_SERVERS` (a `JSON` array), or Settings → Connectors |

Measured together:

- base, web search and the reranker fit 2 CPUs, 2 GB (`tier1-walk`).
- base, web search, the reranker and Shieldstral fit 4 CPUs, 6 GB (`tier1-safety`).
- base and the 1.5B local model, with nothing else fit 4 CPUs, 6 GB (`tier1-local`).
<!-- features-table:end -->

Where a piece runs and how open it is are separate choices. A hosted model can still be open weight,
as Mistral's are.

### Build from source with no account

`selfhost/` builds Alpha from this checkout and runs it with a small open model on CPU. For an install with a
provider key, `deploy/` above is shorter and runs the signed image. It needs no key and
no account.

You need:

- git, `openssl`, and Docker with Compose v2.20 or newer
- about 4 GB of free RAM, and 6 GB once for the image build
- about 15 GB of free disk
- internet access on the first start, to pull images and download the model (Qwen2.5 1.5B, about 1.1 GB)
  from Hugging Face

<!-- readme-walk:start -->
```sh
git clone --branch v0.3.0-preview.50 https://github.com/currentai-org/alpha.git  # x-release-please-version
cd alpha/selfhost
(umask 077 && sed -e "s/^BETTER_AUTH_SECRET=.*/BETTER_AUTH_SECRET=$(openssl rand -hex 32)/" \
  -e "s/^CONTRIBUTION_IP_PEPPER=.*/CONTRIBUTION_IP_PEPPER=$(openssl rand -hex 32)/" \
  -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" .env.example > .env)
echo "ALPHA_ADMIN_EMAILS=you@example.org" >> .env  # your own address: the first admin
docker compose --profile local up --build --wait
```
<!-- readme-walk:end -->

The `sed` line copies `.env.example` to `.env` with a fresh random `BETTER_AUTH_SECRET`,
`CONTRIBUTION_IP_PEPPER` and database password (`POSTGRES_PASSWORD`), readable by you alone (`umask 077`). The local model needs no other values.

The first start builds the image (under 3 minutes in CI on 2 CPUs and 8 GB) and downloads the model.
`docker compose logs -f web` shows the app's log while you wait. Answers are slower and weaker than a
hosted model's. `selfhost/README.md` names a smaller model for a low-memory machine.

Open http://localhost:3000 and create an account with the address you put in `ALPHA_ADMIN_EMAILS`: the
first account, and the admin. The sign-in page asks for the setup code `../deploy/first-sign-up-code.sh`
prints from your `.env`. To check the install without a browser, send one turn. The command asks for
the password, and creates the account if you haven't yet:

<!-- readme-walk-answer:start -->
```sh
SMOKE_NO_UP=1 SMOKE_SIGN_IN=1 ./smoke.sh
```
<!-- readme-walk-answer:end -->

[`selfhost/README.md`](selfhost/README.md) covers sign-in, files, feature flags, the optional profiles and
TLS.

### Stay on a signed release

Each release is a semver tag with a GitHub release and notes in `CHANGELOG.md`. Until 0.3.0, releases
are previews, tagged `v0.3.0-preview.N`. Run a tag, not `main`.

Each tag publishes the app image `ghcr.io/currentai-org/alpha` and the sandbox service image
`ghcr.io/currentai-org/alpha-workspace`. Both are built for amd64 and arm64, signed with `cosign`, and
carry a build provenance attestation. `deploy/compose.yaml` pins the app image to the newest release.

To move a `deploy/` stack to the newest release, run `./update.sh` in `deploy/`. It verifies the new
image's signature, backs up, and starts the new release. It takes previews only when `.env` sets
`ALPHA_UPDATE_CHANNEL=preview`. `deploy/README.md` ("Upgrade") has the manual steps and an hourly timer.

The `agent` compose profile is gone, with agent mode and its model gateway. A stack that ran with it runs
with `sandbox` instead: change `agent` to `sandbox` in `COMPOSE_PROFILES` in `.env` (or the `--profile` you
start with). `selfhost/README.md` ("Code sandbox (demo)") has the rest.

## Run the app by hand

The rest of this page is for running `web/` without Docker and for reading the code.

### Set what the app needs to boot

The app checks these variables at startup. `web/config/env-manifest.mjs` declares every variable, and its
`bootRequiredKeys` decides which ones `web/src/lib/chat/server/env/validate.ts` checks. `web/.env.example`
lists the same keys, one line each.

| Variable                 | What it is                                                                     |
| ------------------------ | ------------------------------------------------------------------------------ |
| `OPENAI_BASE_URL`        | Base URL of any OpenAI-compatible endpoint, ending in `/v1`                    |
| `OPENAI_API_KEY`         | The key for that endpoint                                                      |
| `DATABASE_URL`           | Postgres connection string                                                     |
| `PUBLIC_ORIGIN`          | The origin the app is served from; sign-in builds its callback URLs from it    |
| `ALPHA_EDITION`          | Only with `DEPLOY_ENV=production`. `selfhost` for your own install; `hosted` is for Current AI's deployments |
| `PUBLIC_CMS_PAYLOAD_URL` | Only with `DEPLOY_ENV` set to `production` or `preview` on a build that serves the site. Any URL passes. |

A built server refuses to boot without the variables that apply to it. The dev server (`vite dev`) boots
anyway, logs what is missing, and leaves `/chat` degraded (`web/src/hooks.server.ts`, the `catch` after
`validateEnv()`).

The boot check accepts only `DATABASE_URL`. `web/src/lib/chat/server/db/client.ts` falls back to
`POSTGRES_URL` when it connects, but a server without `DATABASE_URL` still fails the check.

`PUBLIC_CMS_PAYLOAD_URL` only adds an origin to the content security policy (`web/sveltekit.config.js`). No
code here fetches from it.

To turn on sign-in, also set `BETTER_AUTH_SECRET` to 32 or more random bytes. Without it, Better Auth uses
its default secret, which a production build refuses. Anonymous chat still works.

### Choose which models the picker offers

The model list comes from your endpoint's `GET /models`, narrowed by an allowlist.

Off a deployment, `MODEL_ALLOWLIST` is that allowlist: comma-separated model ids, the first one the
default, or `*` for every model the endpoint lists. A run is off a deployment when neither `DEPLOY_ENV` nor
`VERCEL_ENV` says `production` or `preview`. Unset, the allowlist is `swiss-ai/apertus-v1.5-70b`, and no
model loads if your endpoint does not serve that id.

The allowlist alone decides how many models the picker offers (`web/src/lib/chat/server/modelGates.ts`).

Leave `DEPLOY_ENV` (and `VERCEL_ENV`) unset unless you mean to run as a deployment. Setting either to
`production` or `preview` also changes this:

- The picker comes from `web/config/picker.ts`, and `MODEL_ALLOWLIST` is ignored.
- `TASK_MODEL` must name a registered model, or building the model registry throws
  (`web/src/lib/chat/server/models.ts`).
- Unless `ALPHA_EDITION=selfhost`, moderation becomes required. Without Coop or the Shieldstral guard, the
  child-safety check fails closed and every turn is declined. With `ALPHA_EDITION=selfhost`, which
  `selfhost/compose.yaml` sets, turns go unscreened and the boot log says `SELF-HOST, NO SCREEN`
  (`web/src/lib/chat/server/guardGate.ts`).

### Add optional services

Only a model endpoint and Postgres are required. Each service below adds one capability, and the last
column says what happens without it.

| Service                              | What Alpha uses it for                                  | Variables                                                                                | If unset                                                              |
| ------------------------------------ | ------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| An OpenAI-compatible model gateway   | Every chat answer                                       | `OPENAI_BASE_URL`, `OPENAI_API_KEY`                                                      | A production build refuses to boot                                    |
| Postgres (Neon for the hosted install) | Conversations, accounts, settings                     | `DATABASE_URL`                                                                           | A production build refuses to boot                                    |
| Hugging Face's router                | A backup lane for the same model, and models pinned to one Hugging Face inference provider | `HF_BASE_URL`, `HF_TOKEN`                                 | Each model has one lane                                               |
| Mistral's API                        | Mistral models, on a lane of their own                  | `MISTRAL_BASE_URL`, `MISTRAL_API_KEY`, `MISTRAL_MODELS`; or `MISTRAL_CHAT_BASE_URL` with `MISTRAL_CHAT_API_KEY` | No Mistral lane                                                       |
| PostHog                              | Feature flags and product analytics                     | `PUBLIC_POSTHOG_KEY`, `PUBLIC_POSTHOG_HOST`                                              | Each flag takes the fallback written at its call site                 |
| Vercel                               | Hosting for the hosted install, and the deployment environment | `ADAPTER` (build), `DEPLOY_ENV` (falls back to `VERCEL_ENV`)                      | `ADAPTER` defaults to `vercel`; see [Build for a Node host](#build-for-a-node-host) |
| Firecrawl                            | General web search                                      | `FIRECRAWL_API_KEY`                                                                      | Search still runs on Wikipedia, Wikinews, arXiv and OpenAlex          |
| The sandbox service (`sandbox/`) | Running code and files in chat                        | `SANDBOX_URL`, `AGENT_SERVICE_TOKEN`                                               | Chat can't run code or read or write files                            |
| A self-hosted E2B install            | The sandbox each conversation's code runs in            | `E2B_API_URL`, `E2B_API_KEY` (read by `sandbox/`)                                  | The sandbox service refuses to boot unless `AGENT_SANDBOX_BACKEND` is `bwrap` or `docker` |
| Coop                                 | Content and child-safety moderation                     | `COOP_URL`, `COOP_API_KEY`                                                               | Off a deployment, moderation allows everything. On a deployment, child safety fails closed and every turn is declined, unless the Shieldstral guard is the screen |
| The Shieldstral input guard          | Screens each message against `rules.json` before the model sees it | `GUARD_SHADOW_URL` (and the `guard-primary` flag)                             | With the flag off (the default), Coop is the screen                   |
| Resend                               | Sign-in code emails                                     | `RESEND_API_KEY`                                                                         | `SMTP_URL` sends the codes through your own mail server instead. With neither, `vite dev` logs the codes; a self-host edition offers email-and-password sign-in; anywhere else email sign-in does not work (`web/src/lib/chat/server/mailer.ts`) |
| Hugging Face OIDC                    | Sign-in with a Hugging Face account                     | `OPENID_CLIENT_ID`, `OPENID_CLIENT_SECRET`                                               | Without it, and without the `accounts` flag on, the app shows no sign-in link (`/chat/login` still works if typed) |
| Google and GitHub OAuth              | Sign-in with those accounts                             | `GOOGLE_CLIENT_ID`, `GITHUB_CLIENT_ID` and their secrets                                 | That provider is absent from the sign-in screen                       |
| Outside agents (Agent Client Protocol) | An Agents page to chat with an agent you run            | `ACP_AGENTS`; see [selfhost/README.md](selfhost/README.md#outside-agents-optional)        | No Agents page                                                        |
| SyftHub                              | Federated retrieval                                     | `SYFTHUB_API_TOKEN` and the other `SYFTHUB_*`                                            | Federated retrieval is off                                            |

When `MISTRAL_CHAT_BASE_URL` and `MISTRAL_CHAT_API_KEY` are both set, they replace `MISTRAL_BASE_URL` and
`MISTRAL_API_KEY` as the Mistral lane (`web/src/lib/chat/server/mistralKey.ts`). `MISTRAL_MODELS` names the
ids that join the catalog, and the allowlist still decides which of them the picker offers.

The `accounts` PostHog flag decides whether the app offers sign-in. When PostHog cannot answer, the flag
falls back to whether `OPENID_CLIENT_ID` is set (`web/src/lib/chat/server/oidcConfig.ts`, `loginEnabled`).
With neither, the account menu has no Log in link.

`web/src/lib/chat/server/rules.json` is the screening policy: its categories, the queries that detect them,
and the copy a declined turn shows. The Shieldstral guard runs those queries when `guard-primary` is on and
`GUARD_SHADOW_URL` is set. With the flag off, the default, Coop is the screen and applies its own rules.

To run without PostHog, leave its variables unset. `web/src/lib/chat/server/flagKeys.ts` lists every flag
with the default the code uses when PostHog cannot answer.

### Run the dev server

You need an OpenAI-compatible endpoint and Postgres. Put the values in `web/.env.local`. The server reads
`process.env` directly, and `web/vite.config.ts` loads `web/.env.local` into it, so `web/.env` is not
enough. A minimal `web/.env.local`:

```sh
OPENAI_BASE_URL=https://your-endpoint.example/v1
OPENAI_API_KEY=...
MODEL_ALLOWLIST=your-model-id
DATABASE_URL=postgres://postgres:postgres@localhost:5432/aipotluck_test
PUBLIC_ORIGIN=http://localhost:5173
PUBLIC_CMS_PAYLOAD_URL=http://localhost:3000
```

Start Postgres, create the tables, and start the server:

```sh
cd web
pnpm db:start                                     # Postgres in Docker, at the DATABASE_URL above
pnpm db:migrate                                   # create the tables
pnpm exec vite dev
```

`pnpm db:migrate` reads `web/.env` and then `web/.env.local`, and a variable already set in your shell wins
over both. `pnpm dev` is plain `vite dev`.

### Run the tests

`.nvmrc` pins Node 24 LTS (`lts/krypton`), and the `packageManager` field of the root `package.json` names
the pnpm version.

The server unit tests run without outside services:

```sh
cd web
pnpm install --frozen-lockfile
pnpm test:ci:fast
```

The `@mock-model` browser scenarios in `web/e2e/` run on your machine against a mock OpenAI-compatible
model. They need Docker, Playwright's Chromium, and a migrated Postgres the run may write to:

```sh
DATABASE_URL=postgres://... web/scripts/mock-model-e2e.sh
```

The script refuses to start while `web/.env.local` exists, because `web/sveltekit.config.js` would load that
file over the mock model's settings. Move it aside for the run (`mv web/.env.local web/.env.local.off`) and
back afterwards.

The `@provider-contract` scenarios need real models and a deployed preview, so they do not run from a fresh
clone.

The sandbox service has its own unit suite. `make venv` needs Python 3.11+, `uv`, and network access for the
dependencies. The tests call no model. Install bubblewrap (`bwrap`) for a full pass; without it, the tests
that need it skip or fail.

```sh
cd sandbox
make venv
make test
```

### Build for a Node host

`web/sveltekit.config.js` picks the SvelteKit adapter from `ADAPTER`: `vercel` (the default), `node` or
`static`. To build for a plain Node host:

```sh
cd web
ADAPTER=node pnpm build
```

## Find your way around the code

### Follow a chat turn

1. The composer posts the message to `web/src/routes/chat/conversation/[id]/+server.ts`. The handler runs
   retrieval and, when the turn needs it, web search, before it calls the model.
2. `web/src/lib/chat/server/textGeneration/index.ts` builds the prompt, and
   `web/src/lib/chat/server/textGeneration/generate.ts` calls the model's endpoint.
3. Each model in the registry (`web/src/lib/chat/server/models.ts`) carries its endpoint. Gateway models use
   `web/src/lib/chat/server/endpoints/openai/endpointOai.ts`. The agent model uses
   `web/src/lib/chat/server/endpoints/agent/endpointAgent.ts`.
4. When the answer is offered tools, `endpointOai.ts` runs it through
   `web/src/lib/chat/server/loop/runTurnLoop.ts`.
   The loop runs on Pi's agent loop, the published `@earendil-works/pi-agent-core` and
   `@earendil-works/pi-ai` packages, pinned exactly in `web/package.json`. `kitTools.ts` turns each tool
   kit into Pi tools, and `piStreamFn.ts` adapts each request's stream, sent through the lanes with their
   retry and failover, to Pi's stream.
5. The stream carries `routerMetadata`, a field chat-ui added for its own router. Alpha fills it on every
   turn from what the upstream reports: the model and the host that served it. It is saved on the message
   (`web/src/lib/chat/types/Message.ts`), and the provenance views read it from there.

### See which model answered and where the request went

The X-ray panel is in `web/src/lib/chat/components/stack/`.

- `XRayComposerPanel.svelte` is the pill under the composer that opens it, and `StackXRay.svelte` is the
  panel's content. `web/src/lib/chat/stores/stack.ts` holds whether it is open and which answer it
  describes.
- `WhereItWent.svelte` lists each hop of the last message: app server, router, model host, storage. The hops
  come from `web/src/lib/chat/servingRoute.ts`, which reads only what the turn recorded and says "not
  recorded" for anything else.
- `StepByStep.svelte` walks through the turn: searches, tool calls, the model that answered.
- `web/src/lib/chat/servingProvenance.ts` derives who serves each model from configuration, so the UI names
  the right host when the host changes.
- `web/src/lib/chat/messageProvenance.ts` defines the provenance markers stamped on each answer, shared by
  the server and the client.
- `web/src/lib/chat/components/provenance/` holds the per-answer footer and its breakdown.

### Change how Auto picks a model

Auto reads the draft as you type and picks a model before you send.

- `web/src/lib/chat/routing/classifier.ts` defines the contract: a draft goes in, and a typed analysis comes
  out (language, task size, likely skills, each with a confidence).
- `web/src/lib/chat/routing/localClassifier.ts` is the classifier that runs in the browser.
- `web/src/lib/chat/routing/router.ts` scores each model against that analysis. Its header comment gives the
  formula.
- `web/src/lib/chat/routing/benchmarks.ts` and `web/src/lib/chat/routing/data/` hold the numbers it scores
  with. `web/src/lib/chat/routing/catalog.ts` records who makes and who serves each model.
- `web/src/lib/chat/server/autoRoutingGate.ts` turns Auto on with the `auto-routing` PostHog flag. Without
  PostHog, the flag falls back to off.

### Follow a web search

- `web/src/lib/chat/search/triggerStrategy.ts` describes how a turn is judged to need a search, and
  `PUBLIC_SEARCH_TRIGGER` picks the strategy. Two of the strategies use the model-based classifier in
  `web/src/lib/chat/server/search/searchDecision.ts`.
- `web/src/lib/chat/server/search/runSearch.ts` runs the search on the server.
- `web/src/lib/chat/server/search/openSearch.ts` calls the engines: Wikipedia, Wikinews, Firecrawl, OpenAlex,
  arXiv and the Hugging Face Hub. Each engine is one function in that file. To add an engine, add a
  function there.
- `web/src/lib/chat/server/textGeneration/searchGrounding.ts` writes the grounding instructions into the
  system prompt.
- `web/src/lib/chat/server/citationGuard.ts` strips citation markers that no retrieved source backs.

### Trace a code sandbox call

When a chat turn runs code, writes a file or lists a conversation's files, chat calls the sandbox service's
`/mcp` endpoint, and the code runs in a sandbox of that conversation's own.

- `sandbox/api/sandbox_mcp.py` serves the tools (`run_code`, `run_command`, `read_file`, `write_file`,
  `write_table`, `list_files`), and `sandbox/api/app.py` the rest of the service's API.
- `AGENT_SANDBOX_BACKEND` picks the sandbox and defaults to `docker`, which runs each conversation's code in a
  container on the same Docker host, as the `deploy/` and `selfhost/` stacks' `sandbox` profile does. `e2b`
  (`sandbox/api/sandbox_e2b.py`) gives each conversation its own microVM on E2B's cloud or an
  [E2B](https://github.com/e2b-dev/infra) install of your own. `bwrap` runs it under
  bubblewrap on the same machine.
- `sandbox/deploy/e2b-template/` builds the sandbox image.

`sandbox/README.md` covers the service's design, its routes and its unit suite (`make test`).

### Change the look

The design system is the `@aipotluck/alpha-ds` package in `packages/alpha-ds/`.

- `packages/alpha-ds/src/README.md` explains its layers: tokens, components, layout primitives and page
  patterns.
- `packages/alpha-ds/src/tokens/themes.ts` holds the theme seeds the colour tokens derive from.
- `web/src/routes/designsystem/` serves a catalogue of every component at `/designsystem`.
- `web/eslint-rules/alpha-ds/` holds the lint rules that keep chat code on the design system.
- `web/src/lib/chat/design-system.md` describes the chat's own visual conventions.

### Change models and configuration

Configuration that is safe to publish is committed in `web/config/`. Secrets and per-deployment values come
from environment variables.

- `web/config/inference.ts` declares which model fills which role, on which provider. A provider names the
  variable that holds its key, never the key.
- `web/config/picker.ts` lists the models each deployed site's picker offers.
- `web/config/env-manifest.mjs` declares the app's configuration variables and which are required. A few
  platform and build-time variables, such as `VERCEL_ENV`, `ADAPTER` and `POSTGRES_URL`, are read directly
  and not declared there.
- `web/src/lib/chat/server/flagKeys.ts` lists the PostHog flags, and `web/src/lib/chat/server/flags.ts` reads
  them. A flag PostHog cannot answer takes the fallback its call site passes to `flagEnabledOr`. A
  per-account flag read through `flagEnabledForUser`, such as `agent-mode-access`, counts as off.

## Contribute

Alpha is developed in this repository. Work lands on `main` through short-lived pull request branches, and
issues and pull requests are welcome.

- `CONTRIBUTING.md` says how to contribute, and how pull requests are reviewed and merged.
- `GOVERNANCE.md` says who decides what merges and what you can do with the code without asking.
- `SECURITY.md` says how to report a vulnerability.
- `AGENTS.md` is a map of the code for a coding agent working in a fork.
- `docs/operating-alpha.md` is the maintainers' runbook for the hosted install: rollback, database restore,
  and what watches it.
- `docs/guides/` holds reference guides for operators and developers:
  - `docs/guides/safety-screening-matrix.md` lists what is screened, by what, and which settings control it.
  - `docs/guides/workspace-scoping-matrix.md` lists what a workspace owns and what stays personal.
  - `docs/guides/upload-file-type-matrix.md` lists what each attached file type goes through.
  - `docs/guides/auto-model-routing.md` explains how Auto picks a model.
  - `docs/guides/local-client-downloads.md` explains the desktop app download links.
- `web/UPSTREAM.md` records the chat-ui commit Alpha forked from and which directories descend from it.

`.github/workflows/` holds the CI that checks every pull request, builds and signs the images, cuts
releases, and deploys the hosted install.

Comments, test names and data still carry ids from the team's internal tracker (`CUR-`, `SOL-`). The tracker
is not public, so you cannot look those ids up from here.

These are not in this repository:

- the content management system that supplies the marketing pages, and the pages themselves
- secrets, deployment settings and account ids
- Coop's own rules (the Shieldstral guard's policy, `web/src/lib/chat/server/rules.json`, and the optional
  S1 judge's policies, `web/src/lib/chat/server/rules-s1.json`, are here in full)

A few scripts in `web/scripts/`, such as the alerting and the audited production database reader, assume
the hosted install.

## Licence

The code Current AI wrote is MIT (`LICENSE`). `web/` descends from Hugging Face's chat-ui, and the derived
files stay under Apache-2.0 (`web/LICENSE.chat-ui`).

The human-evaluation rubric is adapted from the
[Multilingual AI Safety Evaluation Lab by Roya Pakzad](https://github.com/royapakzad/ai-safety-evaluation-lab)
and keeps its MIT licence with attribution
(`web/src/lib/chat/shared/data/eval/LICENSE.multilingual-ai-safety-lab`).

`THIRD_PARTY_NOTICES.md` lists every third-party piece with its source, licence and location.

Other organisations' names and logos, such as the model makers' marks in `web/static/logos/`, belong to
their owners. They are used only to identify them, imply no endorsement or affiliation, and are not
licensed: see the Trademarks section of `THIRD_PARTY_NOTICES.md`.
