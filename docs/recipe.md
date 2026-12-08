# Recipe: Alpha, an open chat for the public or for your own people

A recipe describes one open stack for one kind of deployer: who it is for, where it sits on the axes a deployer
chooses on, its parts and why each, what it fits, how to install and update it, and what has been shown to work.
Other stacks are written in the same format, so they can be set side by side.

## Who it is for

Anyone who wants one chat that a visitor can use with no account, and that signed-in people can use with their
files, long tasks and a sandbox. It runs on one host with Docker. Most of what it is made of runs on that host;
what leaves the host is a choice made at install.

## Where it sits on the axes

| Axis | This recipe |
| --- | --- |
| Users | Guests with no account, rate-limited per session and per address, and people who sign in, optionally through the organisation's OpenID Connect login. Guest chat can be turned off. |
| Where inference runs | One OpenAI-compatible provider you name (Mistral by default), your own model server, or a 1.5B model on the host with nothing leaving it (`laptop-offline`). |
| Where data lives | Postgres and people's files on the host, or your own Postgres and S3 bucket (`my-cloud`). Files are sealed with a key the install makes for itself. |
| Spending | Message limits per minute by default. A hard cap per person per period through Otari (`money-cap` profile), or LiteLLM (`money-cap-litellm`). |
| Safety | No turn screen by default, and the boot log says so. Shieldstral on the host's CPU (`safety` profile) or an endpoint you run screens every turn once named. With uploads on, an explicit-image screen on the host checks every picture. Code runs in a sandbox behind a Docker socket proxy. |

## Components, and why each

| Part | Why this one | Licence |
| --- | --- | --- |
| Alpha (web and worker) | The chat, sign-in, files, long tasks, limits and the tool loop, from one signed image for amd64 and arm64. | MIT |
| Postgres | Everything Alpha stores, and the job queue its worker reads. | PostgreSQL |
| SearXNG | Web search with sources, run on the host, so no search engine key is needed. | AGPL-3.0 |
| llama.cpp server | The reranker for search results, the on-host model (`local`) and Shieldstral (`safety`), all on CPU from one pinned image. | MIT |
| Otari | Per-person budgets with a reset, between Alpha and the provider (`money-cap`). LiteLLM is the alternative profile. | Apache-2.0 |
| nsfwjs | The explicit-image screen on uploads (`screen`). It holds no known-CSAM hash bank. | MIT |
| sockguard | Lets the sandbox reach Docker without reaching the host (`sandbox`). | MIT |
| text-embeddings-inference, Kokoro, whisper-asr-webservice, Datasette | Optional: answers from your own documents (`rag`), speech, dictation, answers from your own tables (`data`). | Apache-2.0, Apache-2.0, MIT, Apache-2.0 |
| deunhealth | Restarts a service whose health check fails, with no operator. | MIT |

## Fits, and does not fit

Fits:
- A public service with visitors who never sign up, where limits apply per guest and per address.
- An organisation that signs its people in through its own OpenID Connect provider.
- One host: 2 CPUs and 2 GB with a provider, 4 CPUs and 6 GB for the on-host model or Shieldstral (`deploy/README.md`).
- A machine with no internet after install, with the build-from-source stack in `selfhost/`: CI restarts it offline and it still answers.

Does not fit:
- More than one host. Two web processes on one host is the scaling step this install documents.
- A screen out of the box: you own screening, and Shieldstral on 2 CPUs misses its deadline, so turns go on unscreened.
- A known-CSAM hash check on uploads: the image screen has none. Run a hash-matching scanner yourself or leave uploads off.
- Large models on the host: the on-host model is 1.5B on CPU. A GPU is untested in CI.

## Install

```sh
git clone https://github.com/currentai-org/alpha && cd alpha/deploy
./setup.sh
docker compose up -d --wait
```

`setup.sh` asks what may leave the host, which accounts you have and whether you will pay a provider, then
recommends one choice per piece from `features.json`. The presets `laptop-offline`, `box-provider` and
`my-cloud` are saved answers. The app listens on 127.0.0.1:3000; put a TLS proxy in front before anyone else
uses it (`deploy/README.md`).

## Keep it current

```sh
./update.sh
```

It reads the newest release tag, verifies that image with cosign, and pulls it while the old release still
serves. Migrations run forward only, so back up first (`../selfhost/backup.sh`, `deploy/README.md`, "Upgrade").

## What has been shown, and what has not

Shown on every pull request by public CI (`.github/workflows/selfhost.yml`):
- A stranger's README walk reaches a first answer in 15 minutes, and the tier-1 walk reaches a cited answer on 2 CPUs and 2 GB.
- Sign-in through an organisation's login; guest chat off refuses visitors and still answers members; an id flood, a guest's burst and new guests past the cap are refused.
- The money-cap profile refuses a person past their cap and says when it resets.
- Conversations, files and the pepper survive backup and restore.
- On the `selfhost/` stack, every row comes through a move to another Postgres, and every file a move from the volume to an S3 bucket.
- A preview.6 install upgrades to the current build and keeps its data.
- The `selfhost/` stack restarts and answers with no internet.

Not shown: a GPU, more than one host, and a screen on 2 CPUs. CI's provider is a mock model. Whether a real
provider's models call tools is checked by `deploy/tool-call-probe.sh`, five calls per model.
