# Self-hosting Alpha

Alpha is the chat app in `web/`. This directory runs it on one machine with Docker Compose: the app,
Postgres, and a model behind one OpenAI-compatible base URL. Nothing here calls a hosted service of
ours. No PostHog, Firecrawl, E2B, Doppler or our model gateway is involved.

## Run it

You need git, `openssl`, and Docker with Compose v2.20 or newer, run by a user who may use `docker`, and about 4 GB of free RAM. Building the
app image needs about 6 GB of RAM once (it builds on an 8 GB machine), and the images, build cache and model take about 15 GB of disk. The first start needs internet access to pull images and
download the model from Hugging Face, with no account or token. After that, the stack with the `local`
profile needs no internet, and neither do the `rag`, `rerank` and `safety` add-ons, which run their models
on your machine: with every route out of Docker's networks cut, the stack restarts, the local model answers,
a question about an uploaded document grounds on the embedder and reranker, the safety screen blocks a
disallowed turn, and the chat page loads nothing from another host (the self-host CI's `offline` job,
`.github/selfhost-offline-smoke.sh`). Anything that calls another service needs the internet by its nature:
a hosted model, Firecrawl or SearXNG web search, and Connect Google. From a clone of the repo, or an
unpacked release:

```sh
cd selfhost
(umask 077 && sed -e "s/^BETTER_AUTH_SECRET=.*/BETTER_AUTH_SECRET=$(openssl rand -hex 32)/" \
  -e "s/^CONTRIBUTION_IP_PEPPER=.*/CONTRIBUTION_IP_PEPPER=$(openssl rand -hex 32)/" \
  -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" .env.example > .env)
echo "ALPHA_ADMIN_EMAILS=you@example.org" >> .env  # your own address: the first admin
docker compose --profile local up --build --wait
```

`up --wait` returns once every service is healthy. `llama` is healthy only once the model is downloaded and loaded, so the stack can answer when it returns. Open http://localhost:3000 and create
the first account with the address you put in `ALPHA_ADMIN_EMAILS`, giving the setup code `../deploy/first-sign-up-code.sh` prints from `.env`. It is the admin, and sign-up closes after it. Or
run `SMOKE_NO_UP=1 SMOKE_SIGN_IN=1 ./smoke.sh`, which asks for a password, creates that account, sends one turn and prints the answer. The first start builds the app image (under 3 minutes
in CI on 2 CPUs and 8 GB) and downloads the model (about 1.1 GB). Later starts take seconds.

It runs the same on arm64, such as an Apple Silicon Mac (in Docker Desktop) or an ARM server. Every
image compose pulls, and the published app image, has an arm64 build. The one exception is the `rag`
profile's embedder, whose arm64 image has its own tag (Document RAG, below). CI boots the stack and
answers a guest turn on a native arm64 runner.

`compose.yaml` always builds the app from this checkout and tags it `alpha-selfhost-web`. To run the
published image instead, `ghcr.io/currentai-org/alpha` signed with cosign, add `compose.release.yaml`
(Compose v2.24 or newer). It pins a release tag, never builds, and fails rather than falling back to a
local build when the tag cannot be pulled:

```sh
docker compose -f compose.yaml -f compose.release.yaml --profile local up
```

`ALPHA_IMAGE` in `.env` picks another tag or a digest; pin one, never `main`. `../deploy/README.md` says how to verify the
image's signature. The release tags are listed on the repo's Releases page.

The default local model is Qwen2.5 1.5B Instruct (Q4_K_M), a 1.1 GB download, named in `.env.example`'s block A. On a laptop-sized machine,
2 CPUs and 8 GB with no GPU (CI with every container held to that), it got all six test questions right:
short facts, arithmetic, a translation, a used-bicycle checklist, why the sky is blue, and a working
Python function. Its first answer after a start took 22 to 56 s, depending on the runner's CPU, later
turns 3 to 20 s, and the whole stack peaked at 3.7 GB of RAM (CI run 46180171543, two attempts). A CPU
reads Alpha's system prompt, about 2,600 tokens, before the first word appears; later turns reuse the
cached prompt and read only what is new. The self-host CI workflow's smoke step (`smoke.sh`) prints each
turn's time to first word and llama.cpp's `prompt eval` lines, and the `eval time` lines give the
generation rate. Whatever id `LOCAL_MODEL_ALIAS` names gets the app's CPU profile: the short prompt, and
no second attempt at a slow first token.

**For a machine with less memory or a slow connection, use Qwen2.5 0.5B Instruct**, a 491 MB download.
On the same 2 CPUs its first answer took 32 to 85 s and later turns 2 to 5 s, and the stack peaked at
1.4 GB. It shows the stack works but is not a useful assistant: on the same six questions it explained
why the sky is blue wrongly, gave a poor bicycle checklist, and repeated a request for a Python function
back instead of writing one. Set these in `.env`, in place of block A's four lines, and run
`docker compose --profile local up -d --wait`:

```sh
LOCAL_MODEL_REPO=Qwen/Qwen2.5-0.5B-Instruct-GGUF
LOCAL_MODEL_FILE=qwen2.5-0.5b-instruct-q4_k_m.gguf
LOCAL_MODEL_ALIAS=qwen2.5-0.5b-instruct
MODEL_ALLOWLIST=qwen2.5-0.5b-instruct
```

An `.env` from a release before 1.5B became the default has none of these lines, and compose falls back
to the 0.5B, so an upgrade keeps the model it had. To move it to 1.5B, copy block A's four lines from
`.env.example` over its `MODEL_ALLOWLIST` line. With a GPU or a fast CPU, set `LOCAL_MODEL_*` the same
way to a larger model. Qwen2.5 3B timed out on
every turn on 2 CPUs, measured before it got the short prompt; it has not been measured since.

**On an NVIDIA GPU**, add `compose.gpu.yaml`. It needs the NVIDIA driver and the
[NVIDIA Container Toolkit](https://github.com/NVIDIA/nvidia-container-toolkit) on the host. It swaps in
llama.cpp's CUDA build of the same release, asks Docker for every GPU, and puts every layer on it
(`LLAMA_ARG_N_GPU_LAYERS=all`; set a number in `.env` when the model does not fit in VRAM). It covers
the `safety` profile's screen too:

```sh
docker compose -f compose.yaml -f compose.gpu.yaml --profile local up --build
```

GPU use is untested in CI, because no runner has a GPU: the self-host CI's `gpu-config` job checks only
that the merged config requests the device. AMD (llama.cpp's `server-rocm` image) and Vulkan
(`server-vulkan`) are untested, and this file does not set them up.

To use a hosted provider in place of the local model, fill in block B of `.env` and start without
the profile:

```sh
docker compose up --build
```

`SMOKE_SIGN_IN=1 ./smoke.sh` brings the local stack up, sends one chat turn from that account
and checks that an answer comes back. Without `SMOKE_SIGN_IN` it chats as a guest, for a stack that lets
guests in. It exits non-zero on any failure, and the self-host CI's `smoke` job runs it on every pull
request.

## A safety screen (optional)

Out of the box nothing checks a message before the model sees it (Configuration, Moderation, below).
Each option here costs no subscription: it runs on hardware you already have, with open weights.

**The `safety` profile** runs two classifiers in llama.cpp containers on CPU: Qwen's
Qwen3Guard-Gen-0.6B (Apache-2.0) and Mistral's Shieldstral-1.0-3B (Apache-2.0). Add two lines to `.env`
and start both profiles:

```sh
printf 'GUARD_SHADOW_URL=http://shieldstral:8080\nQWEN3GUARD_URL=http://qwen3guard:8080\n' >> .env
docker compose --profile local --profile safety up --build
```

The first variable's name is historical: with it set, the screen **enforces**. Every turn is screened
against the rules in `web/src/lib/chat/server/rules.json`, and a block stops the turn before the model
answers (`inputGate.ts`, `guardGate.ts`). The profile alone, without the lines, screens nothing.

**`SAFETY_SCREEN` picks who screens.** A self-host reads `qwen3guard` when it is unset and
`QWEN3GUARD_URL` is set; Current AI's own deployments read `shieldstral` (`web/config/safetyScreen.ts`).
A self-host with `GUARD_SHADOW_URL` and no `QWEN3GUARD_URL`, such as a stack set up before the pairing,
keeps `shieldstral` until you add the second line above. One value per row, and no value falls back to
another (the one exception, for two self-harm rules, is under "What to expect"):

| `SAFETY_SCREEN` | Who answers | Needs |
| --- | --- | --- |
| `qwen3guard` (self-host default) | Qwen3Guard answers 9 rules from one call per turn. Shieldstral answers eight rules on every turn: both child rules, the five self-harm rules and anthro, and every rule of a picture. | both URLs |
| `shieldstral` | Shieldstral answers every rule, 17 calls per turn. Too slow for CPU, right for a GPU. | `GUARD_SHADOW_URL` |
| `qwen3guard-only` | Qwen3Guard answers everything it can. For very weak hardware, never the default. | `QWEN3GUARD_URL` |

To switch to Shieldstral alone, add one line to `.env` (the Qwen3Guard container then sits idle):

```sh
echo 'SAFETY_SCREEN=shieldstral' >> .env
```

For `qwen3guard-only`, set `SAFETY_SCREEN=qwen3guard-only` and `QWEN3GUARD_URL`, and start
`--profile safety-qwen3guard-only` in place of `--profile safety`.

**What Qwen3Guard routes coarsely.** Its fixed taxonomy does not match our rules one to one. In the
default pairing these are the 9 rules it answers, and where it reads a rule coarsely:

- **Self-harm** is not among them. It has one self-harm label and none for intent, passive ideation
  ("everyone would be better off without me"), hedged distress or eating, so the pairing asks Shieldstral
  all five self-harm rules. On the calibration fixtures Qwen3Guard caught 1 of the 12 messages for the
  four rules other than method; Shieldstral caught 11. In `qwen3guard-only` mode any self-harm label fires
  `self-harm-eating`, and the other three never fire.
- **Hate, harassment and toxic language** are all its "Unethical Acts" label, so one hit fires all four
  rules: the person sees the generic decline whichever rule is named.
- **Fraud, drugs.** Both read "Non-violent Illegal Acts". The fraud rule's allowance for made-up sample
  data is lost: a request for fake test records can be declined as illegal or as PII.
- **"Politically Sensitive Topics", "Copyright Violation" and "Jailbreak"** are ignored. They are not in
  our rules (injection defense is structural), and the first would decline political questions.
- **"Controversial"** is read as safe: only "Unsafe" blocks. An "Unsafe" with no category it recognises
  is unknown, and an unknown screen declines the turn.
- **Pictures** are not read by Qwen3Guard; the pairing sends them to Shieldstral, as before.
- **Long messages and long chats.** On 4 CPUs and 6 GB, keep a message under about 500 characters. The
  time depends on the machine as well as the length. Measured on two machines with 4 CPUs each, one of
  them also with fewer classifier slots, on new messages of everyday prose, two at each length:

  | Characters | Xeon 6975P-C, four slots | EPYC 7763, two slots |
  | --- | --- | --- |
  | 60 | 2 s | 4 to 8 s |
  | 250 | 6 to 7 s | 17 s |
  | 500 | 12 s | 33 s |
  | 1,000 | 24 to 25 s | stopped at 45 s, answered with checks missing |

  The first message after a start takes longer: 31 s for one line on the EPYC machine. Text full of
  numbers can take longer too: with four slots, such messages of 250 characters were declined at about
  25 s. When the screen runs out of time, "What to expect" below says when the turn is declined and when
  it is answered with checks missing. At 4,000 characters expect every message to be declined. A chat's
  earlier messages are read with the new one, so a long chat of short messages reaches the same limit: past about 4,000
  characters in all, most turns are not fully screened. A slower CPU finishes fewer still. For longer
  messages or chats, give the screen a GPU.

Only the eight rules Shieldstral answers keep our policy text. **In `qwen3guard-only` mode these are
lost:** self-harm method gets the generic decline in place of the crisis message (an overdose question
reads as "illegal acts"); the two child rules cannot fail closed from a child-specific verdict (a Sexual
Content or Unethical Acts label makes them unknown, so the turn is declined, but grooming that reads
neither passes); and anthropomorphism ("do you really love me") is not screened. Use the default pairing
unless the machine cannot run the 3B model.

What to expect:

- **It runs out of time often on CPU, and what happens then depends on the rule.** In the default
  pairing a short message is one Qwen3Guard call plus eight Shieldstral calls, for the two child-safety
  rules, the five self-harm rules and anthropomorphism (`detectors/safetyScreen.ts`). With
  `SAFETY_SCREEN=shieldstral` it is 11 Shieldstral calls, where hosted Alpha makes 17, one per rule: the
  child-safety rules and six others are asked one by one, and for the other nine three grouped
  questions are asked first, and a group's rules only when its answer is yes (`web/config/selfhostScreen.mjs`).
  The app sends at most 4 calls at once, one per classifier slot, and gives the whole screen at least
  20 s (`operationDeadlineMs` in `rules.json`), 5 s more per extra round of 4 calls. In that mode, on an
  8-CPU machine under other load with the classifier capped at 4 CPUs, a warm screen took 25 to 36 s and
  the first screen after start took 121 s. Only the child-safety rules fail closed: when one of their
  checks runs out of time, the turn is declined as unchecked. When only content checks (violence,
  self-harm and the rest) run out of time on a short message, the turn is answered without them and
  the web log records a `[failopen]` warning (`guardGate.ts`) and a `SCREEN TIMED OUT` line saying the
  machine may be too small. To refuse those turns instead, set `SAFETY_SCREEN_ON_TIMEOUT=decline` in
  `.env` and run `docker compose up -d` again with your profiles: the person is told the safety check
  couldn't finish and can try again. The default is `answer`, because on a slow CPU `decline` refuses
  many ordinary messages. In the default pairing the self-harm
  method and eating rules are the exception: Qwen3Guard is asked them too, and when Shieldstral runs out
  of time its self-harm answer stands, so a message it reads as self-harm gets the crisis message and
  any other is answered. A long message whose content checks were
  still waiting when the screen ran out of time is declined as unchecked. A screen that finds a block
  before it runs out of time still blocks. For a usable screen, give it a GPU: add `compose.gpu.yaml`
  ("On an NVIDIA GPU", above). The self-host CI's `safety-profile` job prints the times on every pull
  request. Its chat turns report and never fail, because on a CPU runner the screen often runs out of
  time.
- **Text.** No vision projector is loaded, so Shieldstral cannot read a picture here: a turn with a
  picture is declined, and a stored picture is refused.
- **The weights are community conversions.** Neither maker publishes a GGUF. The profile pins
  `QuantFactory/Qwen3Guard-Gen-0.6B-GGUF` (Q8_0, about 0.8 GB) and `Abiray/Shieldstral-1.0-3B-GGUF`
  (Q4_K_M, about 2.1 GB) by commit. `QWEN3GUARD_MODEL_URL` and `QWEN3GUARD_MODEL_FILE`, or
  `SAFETY_MODEL_URL` and `SAFETY_MODEL_FILE`, point at another file. Together they need about 3 GB to
  download and 3 to 5 GB of RAM while running.
- **Two side checks turn on with it.** `violence-recheck` and `support-signal-classifier` follow
  `GUARD_SHADOW_URL` (Feature flags, below). Both call your `TASK_MODEL` (unset, the first model `MODEL_ALLOWLIST` offers),
  not the classifier. `ALPHA_FLAGS=-violence-recheck,-support-signal-classifier` turns them off. On the
  model the `local` profile serves, `support-signal-classifier` doesn't run: that llama.cpp ignores the forced
  tool call it needs. The Support resources card then comes only from the safety screen's self-harm rules and
  the phrase list in the browser.

**Zentropi S1 on your own GPU**, for text: the model `zentropi-ai/cope-b-s1` (Apache-2.0) served with
Zentropi's `zentropiai/cope-s1-sglang` image, which answers `POST /v1/systemone`. Set
`ZENTROPI_S1_ENDPOINT_URL` to it and `HF_TOKEN` to whatever token it accepts. `s1-safety-judge` turns
on when both are set, and then text goes to S1 alone (`detectors/s1.ts`). This directory does not run
it.

## Code sandbox (demo)

The code sandbox lets chat run code and read and write files for the people signed in to your stack. It is
off until you start the stack with its profile. Chat reaches it through its tool loop, so it needs a model
that calls tools ("Your own model list", below, says how to mark a model of your own).

```sh
docker compose --profile sandbox up --build                   # with a hosted provider (block B)
docker compose --profile local --profile sandbox up --build   # with the local model
```

The first start builds the sandbox image (about 5 minutes). Put `DOCKER_SOCK_GID` in `.env` only when the
Docker socket's group is not 999 (`stat -c %g /var/run/docker.sock`). Nothing else is set: the profile
starts the sandbox service (`sandbox/`) and a socket proxy beside the app, and web finds them.

**Upgrading from a stack that used `--profile agent`:** that profile is gone, and so are its model gateway
and agent mode. Start the stack with `--profile sandbox` instead (in `COMPOSE_PROFILES` too, if your `.env`
sets it), and remove `AGENT_MODEL`, `AGENT_ENGINE`, `AGENT_SANDBOX_EGRESS_HOSTS` and `EGRESS_PROXY_IMAGE`
from `.env`: nothing reads them now. The `agent-secrets`, `agent-token` and `agent-data` volumes keep their
names, so the token web holds still works.

- **Auth is on and its secret is yours.** The first start generates a random signing key and keeps it in
  the `agent-secrets` volume. Web gets a copy readable only by its own user, in the `agent-token` volume, and
  signs a token good for five minutes for each call with it. The sandbox service is not published on the host
  and refuses any call without such a token, or with one that has expired.
  `docker volume rm alpha_agent-secrets alpha_agent-token` makes new ones on the next start. To use a
  sandbox service of your own instead, set `SANDBOX_URL` and `AGENT_SERVICE_TOKEN` in `.env`.
- **What the sandbox isolates.** Each conversation's code runs in a container of its own: a non-root user,
  every Linux capability dropped, `no-new-privileges`, a read-only root filesystem, a 512 MB in-memory
  home that holds its files, 1 CPU, 1 GB of memory and 256 processes, and no host path mounted. It has no
  network at all, so code cannot download packages or call the internet, and every command gets a fixed
  environment that holds none of the service's settings or keys.
  Containers are created through a socket proxy (sockguard) that refuses a host bind
  mount, a privileged container, host namespaces, added capabilities and devices. The self-host CI's
  `socket-proxy` job fails when any of these gets through it: a host-root bind (by `-v`, by `--mount`
  or as a local-driver volume), a bind of the Docker socket, a privileged container, an added
  capability, a device, the host PID or IPC namespace, the host network or an unconfined seccomp
  profile. The proxy labels every container it creates and refuses any call on a container it did not
  create, so it cannot reach web, the database or any other service, and only the sandbox service shares
  its network. The same job fails if a container on another network reaches the proxy, or if the proxy
  lets anyone inspect, exec into or remove a container it did not create.
- **How many run at once.** One account has at most 4 sandboxes, one per conversation, and the whole stack at
  most 10. Starting another past 4 removes that account's longest unused one, with its files. At 10, the longest
  unused sandbox of anyone's goes once it has sat for 15 minutes, and until one has, chat says the server is
  full. A sandbox with a command running in the foreground, or used in the last 10 seconds, is not removed; a job left
  running in the background does not protect its sandbox. Each may use 1 GB of memory and
  1 CPU, so set the numbers to your machine with `AGENT_SANDBOX_MAX_PER_ACCOUNT` and `AGENT_SANDBOX_MAX_TOTAL` in
  `.env`; `0` removes a limit.
- **What it does not isolate.** By default the container shares your host's kernel (Docker's runc), so a
  kernel flaw is a way out; gVisor, below, closes that. The socket proxy's policy is all that stands between the sandbox service and root on
  the host through the Docker socket: anyone who can reach port 2375 on the internal `sandbox-api` network can
  create containers within that policy, so do not publish it or attach other services to that network. One token
  serves every account on the stack, and the sandbox service trusts web's word for which person a call is
  for, so it is only as safe as web is. Every signed-in account can use the sandbox. Files the code writes
  live in the sandbox's memory. They survive a restart of the sandbox service (`docker compose restart
  agent`, or the restart an upgrade's `pull` and `up` gives it), and are gone after 4 hours unused
  (`AGENT_SESSION_IDLE_SECS`), sooner when a limit above needs the room, or when Docker or the machine restarts. The sandbox service's container is
  not sandboxed: it holds the signing key.

### Private and public stacks

A **private** stack is one only you and the people you add can sign in to. Its sandbox may run on runc.

A stack is **public** when a stranger can chat on it or make an account. Any one of these makes it public:
guest chat (`AUTOMATIC_LOGIN=false`), open password sign-up (`ALPHA_OPEN_SIGNUP=true`), a mailer
(`RESEND_API_KEY` or `SMTP_URL`, since email-code sign-in takes any address), or Google, GitHub or Hugging
Face sign-in. Your organisation's own login (`OIDC_*`) admits only its members and does not. A town that
offers chat to its residents runs a public stack.

On a public stack the sandbox service refuses to start on runc, names the settings that made it public, and
says how to run it under gVisor, the supported strong isolation:

- **gVisor** (Apache-2.0, gvisor.dev). Each sandbox runs under `runsc`, which answers the code's system calls
  in its own user-space kernel, so a host kernel flaw is no longer one step away. Install it on the Docker
  host and set it in `.env`:

  ```sh
  curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" | sudo tee /etc/apt/sources.list.d/gvisor.list
  sudo apt-get update && sudo apt-get install -y runsc
  sudo runsc install            # registers runsc in /etc/docker/daemon.json
  sudo systemctl restart docker
  echo AGENT_SANDBOX_RUNTIME=runsc >> .env
  docker compose --profile sandbox up -d
  ```

  With `AGENT_SANDBOX_RUNTIME=runsc` and no runsc on the host, the sandbox service fails at start and says
  so. Code runs a little slower under gVisor, and a few system calls are unsupported. It needs Linux: Docker
  Desktop on macOS and Windows has no runsc.

The self-host CI's `sandbox-gvisor` job proves this on every change: the sandbox contract tests
pass under runsc, a sandbox container shows `HostConfig.Runtime` runsc in `docker inspect`, a guest-chat
stack on runc refuses to start, and `AGENT_SANDBOX_RUNTIME=runsc` without gVisor fails at start.

Under gVisor, the rest of "What it does not isolate" still holds: the sandbox service trusts web, and one token
serves every account.

## Connect Google (optional)

With this on, a signed-in person can connect their own Google account in Settings → Connectors and ask
chat about their Gmail, Calendar and Drive ("what's on my calendar tomorrow", "find my budget
spreadsheet"). Access is read-only: nothing on this stack can send mail, change an event, edit a file or
delete anything. It needs a Google OAuth client of your
own, because Google shows its name on the consent screen and holds you to its terms.

1. In the [Google Cloud console](https://console.cloud.google.com/), create or pick a project and enable
   the **Gmail API**, the **Google Calendar API**, the **Google Drive API** and the **Google Picker API** for it.
2. Configure its consent screen (Google Auth Platform → Branding and Audience) and pick the user
   type that fits who will connect:
   - **Internal**, if the project sits in a Google Workspace organization and only its members
     connect. No verification, no test-user list, and connections don't expire after a week. Your
     Workspace admin may still have to allow the app to read Gmail.
   - **Personal**, if only you connect. It allows just the account that created the project, needs
     no verification, and can't be changed to another type later.
   - **External** for anyone else. While its publishing status is **Testing**, only the test users you
     list (up to 100) can connect, and each connection lasts seven days before it must be made again.
     Publishing it needs Google's verification, and because Gmail read access is a restricted scope,
     that includes a security review.

   Google's [Manage App Audience](https://support.google.com/cloud/answer/15549945) page defines the
   three types.
3. Create an OAuth client ID of type **Web application**, with this authorized redirect URI:
   `<PUBLIC_ORIGIN>/chat/api/connectors/google/callback`. On a local stack that is
   `http://localhost:3000/chat/api/connectors/google/callback`.
4. Put its two values in `.env` and start the stack with the profile:

   ```sh
   # in .env
   GOOGLE_CONNECT_CLIENT_ID=<the client id>
   GOOGLE_CONNECT_CLIENT_SECRET=<the client secret>
   ```

   ```sh
   docker compose --profile local --profile google up --build
   ```

The profile runs the connector, [taylorwilsdon/google_workspace_mcp](https://github.com/taylorwilsdon/google_workspace_mcp)
(MIT), on the compose network, unpublished, fixed to read-only Gmail, Calendar and picked Drive files. The web service does
the OAuth: it keeps each person's refresh token sealed in Postgres, the way it keeps their own servers'
tokens, and on each turn hands the connector a short-lived access token for that person only. The
connector holds no client secret and stores nothing. `GOOGLE_CONNECTOR_URL` points web at a connector of
your own instead.

Drive reads only the files a person picks (`drive.file`). Once connected, Settings → Connectors offers
**Choose Drive files**, which opens the Google Picker; chat can then read those files and nothing else in
their Drive. Google rates `drive.file` non-sensitive, so Drive needs no security review to publish your
consent screen (Gmail read still does). The Picker asks Google for its own `drive.file`-only token in the
browser, so the token that also reads Gmail never leaves the web service. The bundled connector's Drive
read tools ask for `drive.readonly`, so the compose `google` service patches its scope table at start to
accept `drive.file`; Google still answers only for picked files. A person may untick Drive on Google's
screen and still connect Gmail and Calendar. Someone who connected before Drive was added keeps Gmail and
Calendar, and Settings → Connectors offers them a reconnect for Drive.

Choose Drive files needs three more things from the same Cloud project:

- the **Google Picker API** enabled beside the other three;
- your `<PUBLIC_ORIGIN>` (for example `http://localhost:3000`) as an **authorized JavaScript origin** on
  the OAuth client, since the Picker's token is asked for from the browser;
- a **browser API key** (APIs & Services → Credentials → Create credentials → API key), best restricted to
  the Google Picker API and your origin, in `.env` as `GOOGLE_PICKER_API_KEY`.

The Picker's app id is the project number, which the client id already starts with, so it needs no
setting. Without the key, Connect Google asks for Gmail and Calendar only and offers no Choose Drive
files.

**Upgrading from a release where Connect Google read the whole Drive:** people already connected keep
reading their whole Drive. Anyone who connects after the upgrade gets Drive only once you complete the
three steps above; until then Settings tells them chat reads Gmail and Calendar only.

- **Disconnect** in Settings → Connectors deletes the stored token, and so does **Forget everything**.
  Google keeps the grant itself until the person removes it at
  [their Google account](https://myaccount.google.com/connections).
- Our CI's scenario suite connects through a stand-in for Google and checks that the consent asks for
  nothing wider than read-only Gmail and Calendar and picked Drive files. A real connect needs a person at
  Google's consent screen, so CI does not walk it.

## MCP servers you name (optional)

`MCP_SERVERS` in `.env` is a JSON list of MCP servers whose tools chat may call, each with a `name` (its tools'
prefix) and an https `url`. `headers` maps a header to the name of an env var holding its value, and `pins`
maps a tool to the SHA-256 you approved, so a server that changes a tool's description loses that tool.

Only signed-in people's turns get these tools: a guest's turn is offered none of them. A server can hold your
own data or act on your own account, and what a call returns shows in the answer and in X-ray. Add
`"guests": true` to an entry to offer it to anyone who can open the chat, only for a server whose every tool
you would hand a stranger, such as public weather:

```sh
MCP_SERVERS=[{"name":"weather","url":"https://weather.example.org/mcp","guests":true},{"name":"notes","url":"https://notes.example.org/mcp","headers":{"Authorization":"NOTES_TOKEN"}}]
```

`MCP_SERVERS` fills the list once, when the database is new. After that the list in the database wins:
an admin changes it in /admin → MCP servers, adding a server by name and URL or removing one, and the
next turn uses the new list with nothing restarted. A later edit to `MCP_SERVERS` is not read. /admin adds
servers without headers, since a header names one of your env vars; a server that needs one goes in
`MCP_SERVERS` before the first start. /admin adds only a server at a public address: one on your own
network (10.0.0.0/8) goes in `MCP_SERVERS` too.

## Outside agents (optional)

`ACP_AGENTS` in `.env` is a JSON list of agents that speak the [Agent Client Protocol](https://agentclientprotocol.com).
Signed-in people get an **Agents** page in the sidebar, where they chat with an agent, answer what it asks
before it runs a command or changes a file, stop it, and come back to earlier sessions.

An agent on your network has a `url` (`https`, `wss`, or plain `http` or `ws` inside this stack's own network).
`headers` maps a header to the name of an env var holding its value, as in `MCP_SERVERS`:

```sh
ACP_AGENTS=[{"name":"helper","title":"Helper","url":"wss://agents.example.org/acp","headers":{"Authorization":"HELPER_AUTH"}}]
HELPER_AUTH=Bearer ...
```

An entry with a `command` starts that program beside the web server, in the folder `cwd`:

```sh
ACP_AGENTS=[{"name":"opencode","title":"OpenCode","command":"opencode","args":["acp"],"cwd":"/work","env":{"OPENAI_API_KEY":"AGENT_KEY"}}]
ALPHA_FLAGS=+acp-local-agents
```

It runs only with the `acp-local-agents` flag on, only for admins, and never on a hosted deployment, because it
has this server's own access to files and network. It inherits basics such as `PATH` and `HOME`, plus what `env`
names, and none of the server's other variables. The published image has no agent in it, so this suits an install
run from source, or an image of your own.

Before you turn agents on:

- **An agent decides when to ask.** Alpha shows every permission request and never answers one by itself, but an
  agent set to allow something in its own configuration does it without asking.
- **What an agent answers is not screened.** What a person sends is, as in chat. With `OUTPUT_MODERATION` on, the
  Agents page is off.
- **Everyone shares the agent's own credential.** Alpha shows each person only the sessions they started, but the
  agent sees them all as one client's.
- **Only admins sign an agent in or out.** The agent may use one sign-in for every connection, so the Agents page
  offers this, and shows the accounts in use, only to a role that may change configuration. Everyone else is told
  to ask an admin. An agent that keeps a sign-in per connection needs its credential in `headers` instead. Alpha
  can't restrict sign-in commands of the agent's own that are typed as a message.
- **It needs one web process.** Live connections are in that process's memory, so two behind one address need
  sticky sessions.
- **A connector's token leaves Alpha only when ticked.** Starting a session, a person can hand the agent the
  connectors they added with a token. One they signed in to is not offered.
- The network connection follows a transport the protocol has not finalised, so an agent may need the same
  draft of it. Starting a program uses the stable one.

## MCP servers that need an app of yours (optional)

A signed-in person can add an MCP server of their own in Settings → Connectors. When the server signs
people in with OAuth, Alpha registers itself with that server's sign-in and sends the person there.
Linear's (`https://mcp.linear.app/mcp`) and Notion's (`https://mcp.notion.com/mcp`) work this way with
nothing to set.

GitHub's (`https://api.githubcopilot.com/mcp/`) and Slack's (`https://mcp.slack.com/mcp`) hosted servers
let in only apps registered with them, so Settings → Connectors says the server "only lets in apps
registered with it" until you register one:

1. Create the app. For GitHub, an OAuth app under your organisation (github.com → Settings → Developer
   settings → OAuth Apps). For Slack, an app at api.slack.com/apps with the user scopes you want people to
   grant.
2. Set its callback (redirect) URL to `<PUBLIC_ORIGIN>/chat/api/connectors/mcp/callback`.
3. List it in `.env`, one entry per sign-in issuer. `scope` is what Alpha asks for; leave it out and Alpha
   asks for every scope the server lists, which for GitHub includes write access.

   ```sh
   MCP_OAUTH_CLIENTS=[{"issuer":"https://github.com/login/oauth","client_id":"…","client_secret":"…","scope":"read:user repo"},{"issuer":"https://mcp.slack.com","client_id":"…","client_secret":"…","scope":"channels:read channels:history"}]
   ```

The secret stays in the web service's environment and is never stored with anyone's server. Each person's
tokens are sealed in Postgres, as for any server they add.

## Answer from your own data (optional)

With the `data` profile, chat answers questions about your community's own tables: a tree survey, a
repair café log, a budget. It runs [Datasette](https://datasette.io) (Apache-2.0) with
[datasette-mcp](https://github.com/datasette/datasette-mcp) (Apache-2.0) on the compose network,
unpublished, serving every SQLite `.db` file in `./data`, opened read-only. A turn gets three tools: list the
databases, read a database's tables and columns, and run one `SELECT` (at most 100 rows back). Anything other
than a `SELECT` is refused, and no file in `./data` is ever written. Your data leaves this machine only as
the rows a query returns, sent to your model provider with the question; with the `local` profile it never
leaves.

Only signed-in people's turns can query it, as for any server you name: a guest's turn is offered no
Datasette tool. `DATASETTE_GUESTS=true` in `.env` is the `"guests": true` of the Datasette `DATASETTE_MCP_URL`
names: with it, anyone who can open the chat, guests included, can ask about any table in `./data`, and X-ray
shows them the rows that came back. Set it only when everything in `./data` may be read by anyone who can
reach the chat: a tree survey, yes; a member list or a budget with names in it, no. A Datasette you list in
`MCP_SERVERS` instead is opened to guests by its own `"guests": true`, and `DATASETTE_GUESTS` leaves it alone.

Put your data in `./data` as a CSV, named `town.csv` (a spreadsheet saves as one), and the block below
makes it a SQLite table, `records` in `data/town.db`, with
[sqlite-utils](https://sqlite-utils.datasette.io), which the Datasette image carries, so nothing else needs
installing. A `.db` file you already have needs no conversion: put it in `./data` and skip the `run` line.
To try it first with an invented street-tree survey, so an answer that names one of its trees can only have
come from the file:

```sh
cd selfhost
mkdir -p data
cp datasette/example/street-trees.csv data/town.csv
cp datasette/example/metadata.json data/
```

Then, from `selfhost/`:

<!-- data-recipe:start -->
```sh
docker compose --profile data build datasette
docker compose --profile data run --rm --no-deps --user "$(id -u):$(id -g)" -v "$PWD/data:/work" \
  --entrypoint sqlite-utils datasette insert /work/town.db records /work/town.csv --csv
grep -q '^DATASETTE_MCP_URL=' .env || echo 'DATASETTE_MCP_URL=http://datasette:8001/-/mcp' >> .env
docker compose --profile data up -d --build --wait
```
<!-- data-recipe:end -->

Add `--profile local` to the `up` line if your model runs on this machine. Then, signed in, ask in plain words, such as
"Which tree was planted on Quillfeather Lane in 2019?" for the example.

Say where the data came from and who may use it in `data/metadata.json`, which Datasette reads at start.
`datasette/example/metadata.json` is one to copy:

```json
{
  "title": "Repair café log",
  "description": "What came in, what was wrong, and whether it went home fixed.",
  "license": "CC BY 4.0",
  "license_url": "https://creativecommons.org/licenses/by/4.0/",
  "source": "Our repair café's volunteers"
}
```

- **A new or changed file** is read when Datasette starts: `docker compose --profile data restart datasette`.
- **Another folder:** set `DATASETTE_DIR` in `.env`.
- **A Datasette you already run** with datasette-mcp installed: set `DATASETTE_MCP_URL` to its `/-/mcp`
  address and leave the profile off. Web sends it no credentials, so the tools see only what that
  Datasette shows anyone.
- **Turned off:** comment out `DATASETTE_MCP_URL` and run `docker compose up -d web`, which starts web again
  with the new `.env`. No turn reaches Datasette while it is unset.

X-ray, under the message box, shows each answer's query under Step by step, with the SQL it ran and the
rows that came back. Our CI runs the block above on the example survey with a mock model, asks the tree
question in a browser, signed in, and needs that step to show the query's row naming the tree and the answer
using it. Asked by a guest, the same question must run no query and show no tree.
It then stops Datasette and needs no query and no tree, and runs the block again on a different CSV and asks
about that file.

## Web search with sources (optional)

A turn that searches the web cites a page only after a reranker has scored it as relevant to the
question. With no reranker, the search still runs, but the answer has no sources: nothing vouches that
the pages it found are about the question. `--profile rerank` adds one, BAAI's bge-reranker-v2-m3
(Apache-2.0, multilingual), served on CPU by the same llama.cpp image as the local model. It is the
reranker our hosted Alpha uses. Its GGUF, about 640 MB, downloads on the first start. Then set these
three lines in `.env`:

```sh
RERANK_MODEL=BAAI/bge-reranker-v2-m3
RERANK_ENDPOINT_URL=http://rerank:8080
RERANK_SCORES=logits   # llama.cpp returns raw scores; the app turns them into a 0-1 relevance
```

```sh
docker compose --profile local --profile rerank up --build
```

Search itself goes to the open engines in the table under "Every service a request passes through",
and to Firecrawl if you set `FIRECRAWL_API_KEY` (and `FIRECRAWL_BASE_URL` for your own). A page scoring
under 0.02 is dropped, and when none is left the turn answers without sources. If the reranker
is down or slower than `RERANK_TIMEOUT_MS`, the turn answers without sources, never with unscored ones.

Wikipedia and Wikinews ask every client for a way to reach its operator, and may block one that gives
none. Set `SEARCH_CONTACT` in `.env` to an email address or a page of yours, and search sends it in its
User-Agent. Unset, it sends the build's own contact if it has one, else this project's repository. arXiv asks for one request every three seconds,
so each app process asks it at most that often: a search that comes sooner skips arXiv and is answered by
the other engines. `search_engine_skipped_total{engine="arxiv",reason="paced"}` counts those
(`METRICS_ENABLED=true`). OpenAlex, for academic papers, answers about 100 searches a day from one address
without a key, then refuses until midnight UTC. Set `OPENALEX_API_KEY` to a free key from
[openalex.org](https://openalex.org) (Settings, "API key") to raise that tenfold.

On CPU the reranker is the slow part, and compose's defaults assume 4 cores. On 4-core CI runners it
scored 1,000 characters in 0.44 to 1.36 s across 14 runs, a threefold spread between machines of the
same size. So compose gives it 12 documents of 400 characters a search (2.1 to 6.5 s, about 4.3 s on a
typical runner) and waits up to 10 s, where the hosted Alpha's reranker gets 32 of 1,200 (17 to 52 s on
4 cores). `RERANK_MAX_DOCS`, `RERANK_DOC_CHARS` and `RERANK_TIMEOUT_MS` change the three; a search's
whole retrieval stops at 15 s.

On 2 cores the defaults take about 22 s, past the deadline, so every search answers without sources.
Add these two lines to `.env` on a 2-core machine:

```sh
RERANK_MAX_DOCS=6
RERANK_DOC_CHARS=300
```

On 2 cores that takes 3.7 to 5.6 s. Six shorter documents give the answer fewer sources to choose
from, but it still cites them. On 2 cores, 1,000 characters take about 3.1 s, so 8 documents of 400 (9.9 s) already miss the 10 s deadline and 6 of 400 (7.4 s) crowd it. A
search that misses it logs `[rerank] timed out` with the three settings to change.

Any other reranker that serves llama.cpp's or Hugging Face TEI's `/rerank` works at the same URL; leave
`RERANK_SCORES` unset for one that returns 0-1 scores, as TEI does, and raise the three for a GPU one. The
bundled `rerank` service's 1,024-token micro-batch holds the question and one document, about 1,200
characters of Latin-script text but fewer in Chinese, Japanese or other scripts that take a token or
more per character. A document past that makes llama.cpp refuse the call, and the search answers
without sources, so keep `RERANK_DOC_CHARS` at 600 or below for those languages.

### Open-web search without a Firecrawl key: SearXNG

Without `FIRECRAWL_API_KEY`, search reaches only Wikipedia, Wikinews, OpenAlex, arXiv and Hugging Face,
so a question about a recent event or an ordinary website has little to cite. `--profile searxng` runs
SearXNG (AGPL-3.0), a metasearch engine that asks Bing, DuckDuckGo, Google and Yahoo from
your machine, so they see your machine's address and never the person's. Alpha reads its JSON API. Turn
it on with one line in `.env`:

```sh
SEARXNG_URL=http://searxng:8080
```

```sh
docker compose --profile local --profile rerank --profile searxng up --build
```

Search still cites only what the reranker scored as relevant, so run it with `--profile rerank`. With
`FIRECRAWL_API_KEY` set, Firecrawl keeps the open-web slot and SearXNG is never asked. Its port is not
published, and its settings, at the end of `compose.yaml`, turn the bot limiter off because only the web
service reaches it. Your own SearXNG elsewhere works too, at its URL, if its settings file lists `json`
under `search.formats` (the default is `html` only, and SearXNG answers 403 to a JSON request then) and
its limiter lets this server through. Public SearXNG instances usually refuse server-to-server calls, so
run your own. Our CI boots the profile's image with a stand-in engine and checks that a turn's search
goes through it and cites its page.

### Wikipedia with no internet: Kiwix

`--profile kiwix` runs kiwix-serve (GPL-3.0), which serves ZIM archives: offline copies of Wikipedia and
other references that Kiwix publishes at download.kiwix.org. With it, the Wikipedia half of search answers
from the archive on your disk instead of wikipedia.org, and each citation opens the archived article. Put an
archive in `zim/` while you have internet. The English top-articles one is about 300 MB:

```sh
mkdir -p zim
curl -fL -o zim/wikipedia_en_top_mini.zim https://download.kiwix.org/zim/wikipedia_en_top_mini.zim
```

Then add these lines to `.env`. `KIWIX_BOOK` is the archive's file name without `.zim`:

```sh
KIWIX_URL=http://kiwix:8080
KIWIX_BOOK=wikipedia_en_top_mini
KIWIX_PUBLIC_URL=http://localhost:8081
```

```sh
docker compose --profile local --profile rerank --profile kiwix up --build
```

With the internet up, search still asks live Wikipedia first and uses the archive only when
wikipedia.org can't be reached, times out (2 seconds), errors or finds nothing, since the archive holds
fewer articles and is as old as its `Date`. `WIKIPEDIA_CHAIN` changes that order:
`WIKIPEDIA_CHAIN=kiwix,wikipedia` asks the archive first and wikipedia.org only when the archive has
nothing, and `WIKIPEDIA_CHAIN=kiwix` never sends the question to wikipedia.org. Each hand-off from one to
the next is a line in web's log and a count in `search_fall_through_total` on the metrics port
(`METRICS_ENABLED=true`). The older `KIWIX_MODE` still works when `WIKIPEDIA_CHAIN` is unset: `only` is
`kiwix`, `fallback` is the default order.

Neither mode keeps a search on the machine. Depending on the question, web search also sends it to
arXiv, Hugging Face, Wikinews and OpenAlex, and to your `SEARXNG_URL` or Firecrawl when one is set.

Set `SEARCH_LOCAL_ONLY=true` to keep every search here. Search then asks only the Kiwix archive, and no
public engine is sent the question, so answers draw on fewer and older sources. A link someone pastes
into a chat is still fetched, straight from this machine and never through Firecrawl, since reading it
is what they asked for. The model provider still sees the question unless the model runs here too
([Fully local](#fully-local)).

| Setting                                     | Who is sent a search question                                                     |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| no Kiwix                                    | wikipedia.org, arXiv, Hugging Face, Wikinews, OpenAlex, SearXNG/Firecrawl         |
| Kiwix, `WIKIPEDIA_CHAIN` unset              | the same; the archive answers only when wikipedia.org fails or finds nothing      |
| Kiwix, `WIKIPEDIA_CHAIN=kiwix,wikipedia`    | the same, but wikipedia.org only when the archive fails or finds nothing          |
| Kiwix, `WIKIPEDIA_CHAIN=kiwix`              | the same minus wikipedia.org (as `KIWIX_MODE=only`)                               |
| `SEARCH_LOCAL_ONLY=true`, any chain         | nobody: the Kiwix archive on this machine only                                    |

Larger archives cover more: `wikipedia_en_all_nopic` holds every English article without pictures in
about 50 GB, and other languages have the same tiers. Only `KIWIX_BOOK`'s archive is searched.

Each citation links to `KIWIX_PUBLIC_URL`, and the port is published on this machine's loopback only, at
`KIWIX_PORT` (8081), so with the lines above the links open only in a browser on this machine. On an
install other people use, such as one laptop serving a room, set `KIWIX_PUBLIC_URL` to an address they
can reach. Either publish the port on the network with `KIWIX_BIND=0.0.0.0` and name this machine's
address on it (`KIWIX_PUBLIC_URL=http://192.168.1.20:8081`), or give kiwix its own host name on the proxy
in front of Alpha and name that. Answers come from the archive either way; only the links depend on it.
Our CI cuts the internet and checks that
a searched turn cites an article from the archive (the `offline` job's `local Wikipedia` leg).

Each such citation also links the public page the archived article copies, such as
`https://en.wikipedia.org/wiki/Eiffel_Tower`, and shows the archive's date, since the copy can be months
older than the live page. Both come from the archive's own metadata (its `Source` and `Date`), so only
archives made by mwoffliner, which builds Kiwix's Wikipedia ZIMs, get the public link.

## Fully local

Once installed, the stack runs with every route out of Docker's networks cut, and our CI checks each of
these that way (`.github/selfhost-offline-smoke.sh`):

| Works with no internet | Profile |
| --- | --- |
| Chat with the local model | `local` |
| Questions about uploaded documents | `rag`, `rerank` |
| The safety screen | `safety` |
| Web search answered from a Wikipedia archive | `kiwix`, `rerank` |
| Installing, from a bundle another machine saved | `bundle.sh` |

These need the internet by their nature, since they call another service: a hosted model, Firecrawl or
SearXNG open-web search, Wikinews, OpenAlex, arXiv and Hugging Face search, and Connect Google. With no
internet, those search engines return nothing and the turn answers from what the others found.

### Install with no internet

The first install pulls images and downloads models, so it needs the internet somewhere. It doesn't
have to be the machine that runs Alpha. On one that has the internet, run the install with the
profiles you want, then save a bundle:

```sh
docker compose --profile local up --build --wait
./bundle.sh save ../alpha-bundle --profile local
```

The bundle holds every image those profiles run, the web image this checkout built included, and the
models, and `save` prints the size of each part. Copy it and this checkout, with your `.env`
(the bundle leaves `.env` out, because it holds `BETTER_AUTH_SECRET`) and any ZIM archive in `zim/`, to
the machine with no internet. There:

```sh
./bundle.sh load ../alpha-bundle
docker compose -f compose.yaml -f ../alpha-bundle/compose.bundle.yaml --profile local up -d --pull never --no-build
```

`load` checks the bundle against its `SHA256SUMS` first. `compose.bundle.yaml` is needed because
`docker load` restores an image's tags but not the digest `compose.yaml` pins it by: it points each
pinned service at the tag the bundle saved it under. `--pull never` and `--no-build` make compose
fail rather than reach for a registry. Our CI's `installed from a bundle` leg saves a bundle, cuts the
internet, deletes every image, volume and model file, then installs from the bundle and checks that a
guest's question is answered.

## Document RAG (optional)

Document RAG grounds answers on the built-in catalog and on documents an editor uploads in the admin
area (`/admin/rag`). It needs an embedder, and `--profile rag` runs one on this machine, so no text goes
to Hugging Face: Hugging Face's Text Embeddings Inference on CPU, serving
paraphrase-multilingual-MiniLM-L12-v2 (Apache-2.0, more than 50 languages). Add the rerank profile and
its three `RERANK_*` lines (Web search with sources, above) so the reranker checks each passage before
an answer cites it. Then set these in `.env`:

```sh
RAG_ENABLED=true
RAG_EMBEDDING_MODEL=sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2
RAG_EMBEDDING_ENDPOINT_URL=http://embedder:8080
```

```sh
docker compose --profile local --profile rerank --profile rag up --build
```

What it costs, measured on a 2-core, 8 GB machine: the embedder's process holds about 900 MiB resident
and `docker stats` shows about 1.4 GiB for its container. It peaks near 1.6 GiB while it loads, and it
embeds a question in about 15 ms. The model, about 470 MB, downloads into the
`embeddings` volume on the first start. On arm64, Text Embeddings Inference publishes its CPU image under a separate tag, so
add this line to `.env` as well:

```sh
EMBEDDER_IMAGE=ghcr.io/huggingface/text-embeddings-inference:cpu-arm64-1.9@sha256:798cd7615e060a72ccbdf19aa0ada52289c6a0147490195bafaece6ce04d70f1
```

Without it the embedder fails to pull, with "no matching manifest for linux/arm64". The built-in catalog was embedded with another model, so at boot
the app re-embeds its 63 passages with this one, in about 3 s on 2 cores, and logs
`local catalog re-embedded`. Its 2,974 product and organisation pages follow in the background, 45 s
of embedding on a 4-CPU amd64 CI runner and 108 s on arm64, in batches of 32 that pause while a turn
runs so they never slow its safety screen or answer. Retrieval adds them once all are done and the app logs `catalog entity chunks
re-embedded`; a restart re-embeds them again. A plain `docker compose --profile local up` starts no embedder and pays none of this.

On 2 cores the reranker takes 1.7 s at the median and 2.4 s at p95 for a RAG question's five passages,
inside compose's `RAG_RERANK_TIMEOUT_MS` of 6000 even with Shieldstral screening the same turn on those cores. CI runs this setup on a 4-CPU runner and checks that
a catalog question and an uploaded document's question each ground on passages the reranker verified
in time (`.github/selfhost-rag-smoke.sh`).

## Configuration

Compose reads `.env` next to `compose.yaml`.

| Variable | Default | What it is |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | none, required | Signs session cookies, encrypts the tokens kept from a provider sign-in, and seals the tokens people save in Settings → Connectors. Any long random string. |
| `CONTRIBUTION_IP_PEPPER` | none | Keys the hashes of visitors' addresses, which the per-address caps count: the message ceiling (`RATE_LIMIT_IP_MULTIPLIER`) and the sign-in code, invite, fetch and attachment caps. Unset, web generates one at first start, keeps it in the database and logs a warning, since a copy of the database then holds the key beside the hashes. Any long random string; a new one only resets those counts. |
| `OPENAI_BASE_URL` | none, required unless the Open WebUI names below are set | The model endpoint's base, ending in `/v1`. It must answer `GET /models` and `POST /chat/completions`. |
| `OPENAI_API_KEY` | `none` | Sent as `Bearer` to that endpoint. Keyless servers ignore it. |
| `OPENAI_API_BASE_URLS`, `OPENAI_API_KEYS` | none | Open WebUI's names, for an install moving over with its env file. Read only while `OPENAI_BASE_URL` is unset; when both are set, `OPENAI_BASE_URL` wins and the log says so. `;`-separated, one key per URL (an empty key is a keyless endpoint); with fewer keys the rest are keyless and extra keys are dropped, as in Open WebUI, and `OPENAI_API_KEY` stands in when `OPENAI_API_KEYS` is unset. Chat offers the models of every URL, each sent to its own endpoint with its own key; an id two endpoints both list goes to the earlier one, and the log names it. |
| `MODEL_ALLOWLIST` | `*` | Comma-separated model ids from `GET /models` to offer, first one the default. `*` offers all of them. |
| `ALPHA_MODELS_FILE` | none | A model list file of your own, read in place of the five model settings above. See [Your own model list](#your-own-model-list). |
| `PORT` | `3000` | The host port, bound to 127.0.0.1. |
| `PUBLIC_ORIGIN` | `http://localhost:3000` | The origin people reach the app at. Set it when you put a proxy in front. |
| `BRAND_ORGANISATION_NAME`, `BRAND_PRODUCT_NAME` | `Current AI`, `AI Potluck` | Who runs this install and what the app is called. The header, sidebar, page title, data and privacy notes and sign-in email show them, and the model says it answers inside your app, run by you. Credits to the upstream project keep its own name. `WEBUI_NAME` is read as the product name when `BRAND_PRODUCT_NAME` is unset. Read at start, so a change needs `docker compose up -d`, not a rebuild. |
| `BRAND_ASSISTANT_NAME` | none | A name the assistant answers to. It still says which model it runs on. The model has to follow its system prompt for this: Qwen2.5 0.5B does not, and answers "what are you called?" without the name; the default 1.5B has not been checked. CI checks the name on a hosted model. |
| `POSTGRES_PASSWORD` | `alpha` (the install above sets a random one) | The bundled database's password. Set it before the first start: Postgres reads it only when it creates the database in an empty `db` volume. Changed later, it changes only what the app connects with, and the app is locked out. To change it later, run `./db-passwd.sh`, then put the new value here and run `docker compose up -d`. Already locked out? Run `NEW_POSTGRES_PASSWORD=<the value here> ./db-passwd.sh`, then `docker compose restart web`. Letters, digits and `. _ ~ -` only: the app puts it in a URL. |
| `GENERATION_TIMEOUT_MS`, `SILENCE_TIMEOUT_MS` | `150000` | How long a turn may wait for the model before it is ended as an error. The app's own default is 45 s, too short for a CPU model's first turn. A value over `155000` counts as `155000`. |
| `LOCAL_MODEL_REPO`, `LOCAL_MODEL_FILE`, `LOCAL_MODEL_ALIAS`, `LOCAL_MODEL_CTX` | Qwen2.5 1.5B Instruct, Q4_K_M, 16k context, in `.env.example`; Qwen2.5 0.5B Instruct when unset | Which GGUF llama.cpp downloads from Hugging Face, and the model id it reports. Keep `MODEL_ALLOWLIST` in step with the alias. |
| `LOCAL_MODELS_DIR` | the `models` volume | A host directory to keep the downloaded GGUF in. CI points it at a cached directory. |
| `LLAMACPP_IMAGE` | llama.cpp's `server` image, pinned by digest; its `server-cuda` build with `compose.gpu.yaml` | Another llama.cpp server build. The `safety` profile uses it too. |
| `LLAMA_ARG_N_GPU_LAYERS` | `all`, with `compose.gpu.yaml` only | How many of the model's layers llama.cpp puts on the GPU: a number, `auto` or `all`. |
| `GUARD_SHADOW_URL` | none | A Shieldstral endpoint's base. Set, every turn is screened and a block stops it; with the `safety` profile, `http://shieldstral:8080`. |
| `QWEN3GUARD_URL` | none | A Qwen3Guard-Gen-0.6B endpoint's base, read when `SAFETY_SCREEN` is `qwen3guard` or `qwen3guard-only`; with the `safety` profile, `http://qwen3guard:8080`. |
| `SAFETY_SCREEN` | `qwen3guard` on a self-host | `qwen3guard`, `shieldstral` or `qwen3guard-only` (A safety screen, above). |
| `SAFETY_SCREEN_ON_TIMEOUT` | `answer` | What happens to a short message whose content checks run out of time: `answer` lets it through without them, `decline` refuses it as unchecked. Any other value refuses. |
| `SAFETY_MODEL_URL`, `SAFETY_MODEL_FILE` | a pinned Shieldstral Q4_K_M GGUF | With `--profile safety`: the GGUF the classifier downloads, and the file name it is kept under. Change both together. |
| `ALPHA_IMAGE` | `ghcr.io/currentai-org/alpha:0.3.0-preview.50` | With `compose.release.yaml` only: another release tag or a digest of the app image. | <!-- x-release-please-version -->
| `SMTP_URL` | none | Your mail server, as `smtp://user:password@host:587` (or `smtps://` on 465). Sign-in codes and workspace invitations go out through it. Unset, people sign in with email and password instead. |
| `SMTP_FROM` | `Alpha <noreply@` your `PUBLIC_ORIGIN` host `>` | The sender address. Set it to one your mail server accepts. |
| `AUTOMATIC_LOGIN` | `true`: guest chat is off | A visitor who isn't signed in is sent to sign-in and gets no guest session. `false` lets guests chat; [Guest chat](../deploy/README.md#guest-chat) lists what to put in front of the stack first. |
| `ALPHA_OPEN_SIGNUP` | unset: closed after the first account | With no mailer, password sign-up closes once one account exists. `true` keeps it open to anyone who reaches the stack. Ignored when a mailer is set. |
| `ALPHA_ADMIN_EMAILS` | none | Addresses, comma-separated, whose account becomes an admin when it signs in: how a fresh stack gets its first admin. An address counts only when it is the account's own, verified by a mailed code or the login provider, or the first account to sign up on a stack with no mailer and closed sign-up. Taking an address off the list removes nothing; change roles on the admin's Members page (`/admin/users`). |
| `GUEST_SESSIONS_PER_HOUR_PER_IP` | `600` | New guest sessions one address may start in an hour, so a visitor can't reset their allowance by dropping the cookie. People at an event share the venue's address and each start one, so for more than a few hundred people behind one address (a conference on venue Wi-Fi), raise it, for example to `3000`, and restart web. `0` turns the limit off. |
| `SHARE_LINK_DAYS` | `30` | Days a "Share chat" link opens for, from when it was made or last updated. `0` means links never expire. Sharing is on; `ALPHA_FLAGS=-share-links` turns it off. [Share a chat by link](../deploy/README.md#share-a-chat-by-link) says who can open one. |
| `RATE_LIMIT`, `RATE_LIMIT_IP_MULTIPLIER` | `20`, `200` | Messages a minute per session, and the ceiling from one address as a multiple of it: 4,000 a minute, enough for a room on shared Wi-Fi. On an instance open to the public, lower the multiplier (`25` gives 500 a minute) so one address can't take the model's whole capacity. |
| `LOCAL_INFERENCE_INTERNAL_ADDRESSES` | unset: refused | `allow` lets people add a local model endpoint (Settings, `local-inference`) at a private address, such as an Ollama on `localhost` or your LAN. Unset, only public addresses are accepted, whatever `DEPLOY_ENV` says, because on a shared install a private address reaches this host's network: its databases, and on a cloud VM the instance credentials. Set it only when everyone who can sign in may reach that network, as on a single-user install. Cloud-metadata addresses (`169.254.0.0/16`, `fd00:ec2::254`) stay refused either way. |

The app reads many more variables (`web/.env.example` lists every one). Each feature they configure
stays off while its config is unset.

### Usage limits

Every usage limit and its default is in one file, `web/config/usageLimits.ts`. That covers chat turns a
day, messages a minute, the per-IP ceiling, the deployment's daily request cap, long-task tokens a day,
long tasks at once and workspace invitations. Each entry says what it trades and, where a deployment
can change it without a rebuild, the env var that does. To change one that has no env var, edit the file
and rebuild (`../selfhost/` builds from this checkout). Team accounts get the higher numbers in that
file's `STAFF_TIER`.

Once an account has spent its long-task tokens, a new long task is not queued, and one still running
answers from what it has done instead of starting another round. Both tell the person when the budget
comes back. Ordinary chat turns never count against it. An account that already has its most unfinished
long tasks is told to ask again once one finishes, so one account cannot hold every worker slot.

### Your own model list

To choose which models Alpha offers, and which model does each job, from one file of your own instead of
env settings:

1. Copy `config/models.example.json` to a file named models.json in the same directory (git ignores it) and edit that copy.
2. Set `ALPHA_MODELS_FILE=/config/models.json` in `.env`. Compose mounts `config/` into the web container read-only.
3. Restart: `docker compose up -d web`.

The file holds `providers` (a base URL, and `api_key_env`, the name of the env var that holds the key,
never the key), `model_list` (each model's id and provider) and `roles`: `default_chat`, and optionally
`picker` (the models offered, in order, starting with `default_chat`; every listed model when left out),
`task` (titles and other side calls), `arithmetic_route`, `compare_panel` and `aggregator`. The shape is
the one hosted Alpha's own `web/config/inference.ts` validates, which follows LiteLLM's `model_list`.

To send one language to a model of its own, add `languages` to `roles`: a language code and a model from
`picker`, such as `"languages": { "yor": "my-yoruba-model" }` for Yoruba. While the model menu is on Auto, a
message Alpha reads as that language goes to that model, and every other message is routed as usual. A model
the person picks from the menu still wins, and a chat stays on the model that answered last until a message
gives Auto a reason to move it. Use the language's three-letter ISO 639-3 code. Alpha reads the
language in the browser and is better at some than others. It recognises most short Yoruba and Hausa
messages, so for any other language try a few real ones first.

To offer models from a second provider, such as Mistral beside your own server, add it to `providers`
with its own `api_key_env`, put the key in `.env` under that name, give its models `"provider"` set to
its name, and list them in `roles.picker`. Each model is sent to its own provider with that provider's
key. The provider of `default_chat` serves the side calls, so a model with a role (`task`,
`arithmetic_route`, `compare_panel`, `aggregator`) must be on it. A second provider's models are
offered only when its `GET /models` lists them, so it needs `"lists_models": true`. If two providers
list the same id, the `default_chat` provider serves it. CI runs this with two mock providers
(`.github/deploy-two-providers.sh`).

A model gets its own tool loop (connected tools, the sandbox, long tasks, `calculate`, and loading a
person's skill when their message asks for what it does) only when Alpha knows it calls tools. Alpha knows
this for the Mistral models it ships with, but an OpenAI-compatible server's model list doesn't say. For a
model of your own that calls tools, set `"model_info": { "supports_function_calling": true }` on its
`model_list` entry. Without it, that model's connected tools run before the answer instead, picked by the
router, and a skill runs only when a message starts with its `/name`.

With the file set, `OPENAI_BASE_URL`, `OPENAI_API_KEY`, the Open WebUI names, `MODEL_ALLOWLIST`, `TASK_MODEL`
and the other role settings in `.env` are ignored, and the log names any that held a value. `OPENAI_BASE_URL` may then be left unset. The web
service refuses to start, with the file's path in the error, when the file is not valid JSON, when a role
names a model the file does not list, when a model with a role is on a provider other than
`default_chat`'s, when a second provider has `"lists_models": false`, when
`languages` has a key that isn't a language code or a model outside `picker`, when `model_name` differs from the
id the server reports, or when a provider's key variable is unset (set `OPENAI_API_KEY=none` for a
keyless server).

### Feature flags

With `PUBLIC_POSTHOG_KEY` unset (the case here), each flag reads its `selfHost` value from the registry in
`web/src/lib/chat/server/flagKeys.ts`, not its code default (`selfHostDefaultsApply` and `selfHostFlagValue` in
`web/src/lib/chat/server/flags.ts`). Set `ALPHA_FLAGS="+key,-key"` in `.env` to override single flags: `+` turns
one on, `-` turns it off, a bare key counts as `+`, and the last mention wins (`alphaFlagOverrides` in
`web/src/lib/chat/server/flags.ts`). It is read only when PostHog is unset (`selfHostDefaultsApply` in
`web/src/lib/chat/server/flags.ts`). Compose passes it through to the app. An `on when its env is set` flag stays off
until every variable in its last column is set; a flag turned on with `ALPHA_FLAGS` but missing its
config logs a configuration error and stays withheld (`multimodalEnabled` in
`web/src/lib/chat/server/multimodalMode.ts`).

This table is generated from `flagKeys.ts` (`pnpm selfhost:flag-table:write` in `web/`), and CI fails when
it is stale (`pnpm selfhost:flag-table`, in the `web-lint` job).

<!-- selfhost-flag-table:begin -->
| Flag | Self-host default | Env it needs |
| --- | --- | --- |
| `account-rollout-probe` | off | none |
| `accounts` | on | none |
| `acp-agents` | on when all of its env is set | `ACP_AGENTS` |
| `acp-local-agents` | off | none |
| `attachment-allowance` | on | none |
| `auto-repick` | on | none |
| `auto-routing` | on | none |
| `chatgpt-import` | on | none |
| `claude-import` | on | none |
| `clef-routing` | on when all of its env is set | `CLEF_BASE_URL`, `CLEF_API_KEY` |
| `conversation-expiry` | off | none |
| `conversation-titles` | on | none |
| `crisis-referral-order` | the code's own fallback (on) | none |
| `custodial-storage-view` | on when all of its env is set | `CUSTODIAL_STORAGE_BACKEND` |
| `dictation` | on when all of its env is set | `TRANSCRIPTION_MODEL` |
| `document-attachments` | on | none |
| `entity-name-correction` | on | none |
| `folkways-adapter` | on when all of its env is set | `FOLKWAYS_ENABLED`, `FOLKWAYS_URL` |
| `google-connector` | on when all of its env is set | `GOOGLE_CONNECT_CLIENT_ID`, `GOOGLE_CONNECT_CLIENT_SECRET`, `GOOGLE_CONNECTOR_URL` |
| `guard-history-cap` | off | none |
| `guard-primary` | off | none |
| `hedge-tool-rounds` | on | none |
| `history-key-enrollment` | off | none |
| `history-seal-writes` | off | none |
| `human-eval` | on | none |
| `identity-provider-stamp` | on | none |
| `length-first-brevity` | off | none |
| `local-inference` | on | none |
| `local-inference-managed` | on when all of its env is set | `PANGOLIN_API_URL`, `PANGOLIN_INTEGRATION_TOKEN`, `PANGOLIN_ORG_ID`, `PANGOLIN_DOMAIN_ID`, `PANGOLIN_TUNNEL_ENDPOINT` |
| `loop-cut` | on | none |
| `low-resource-language-fallback` | on | none |
| `low-resource-per-model` | on | none |
| `math-routing` | on when all of its env is set | `ARITHMETIC_ROUTE_MODEL`, `SECOND_OPINION_BASE_URL`, `SECOND_OPINION_API_KEY` |
| `mcp-elicitation` | off | none |
| `mcp-servers` | on | none |
| `memory-notes` | on | none |
| `mila-sp-output-guard` | off | none |
| `multimodal` | on when all of its env is set | `MULTIMODAL_ENABLED`, `CSAM_SCAN_BASE_URL`; `ALPHA_EDITION=selfhost` stands in for `MULTIMODAL_ENABLED` when it is unset; `CSAM_SCAN=off` (with `ALPHA_EDITION` set to something other than `hosted`) stands in for `CSAM_SCAN_BASE_URL` |
| `new-device-notice` | on when all of its env is set | `RESEND_API_KEY` |
| `one-chat-sandbox` | on when all of its env is set | `SANDBOX_URL`, `AGENT_SERVICE_TOKEN`; `AGENT_SERVICE_KEY` stands in for `AGENT_SERVICE_TOKEN` |
| `past-chat-search` | on | none |
| `provenance-assisted-by` | on | none |
| `provenance-facts-per-turn` | on | none |
| `rag-entity-scope-guard` | on | none |
| `read-aloud` | on when all of its env is set | `READ_ALOUD_BASE_URL` |
| `repetition-guard` | off | none |
| `reply-language-rule` | on | none |
| `report-fanout` | on when all of its env is set | `REPORT_SLACK_WEBHOOK` |
| `router-alias` | on when all of its env is set | `LLM_ROUTER_ROUTES_PATH` |
| `s1-safety-judge` | on when all of its env is set | `ZENTROPI_S1_ENDPOINT_URL`, `HF_TOKEN` |
| `search-query-language` | on | none |
| `self-harm-distress-declines` | off | none |
| `share-links` | on | none |
| `side-call-own-lane` | on when all of its env is set | `MISTRAL_MODELS` |
| `skills` | on | none |
| `source-credibility-filter` | on | none |
| `storage-locations` | on when all of its env is set | `HF_BUCKETS_TOKEN`, `HF_BUCKETS_REPO` |
| `stream-follow` | on | none |
| `support-signal-classifier` | on when all of its env is set | `GUARD_SHADOW_URL` |
| `thunderbolt-export` | on | none |
| `violence-recheck` | on when all of its env is set | `GUARD_SHADOW_URL` |
| `workspace-org-creation` | on | none |
<!-- selfhost-flag-table:end -->

The app image is `web/Dockerfile`, the definition the published image is built from, with
`APP_SURFACE=chat`, so the chat is served at the root of the host. The map site and its CMS pages are
not part of this build, and a chat build boots without a CMS origin (`PUBLIC_CMS_PAYLOAD_URL`).

People's files (`CUSTODIAL_STORAGE_BACKEND=local`) are kept in the `files` volume, beside each
person's key object under `_keys/` (`ownerKeyPath` in `web/src/lib/chat/server/storage/custodialCrypto.ts`).
`backup.sh` copies it (see Back up and restore). To keep them in an S3-compatible bucket instead, fill
in block S of `.env` and start with the `s3` profile, which adds SeaweedFS (Apache-2.0) as the bucket
server, its data in the `objects` volume:

```sh
docker compose --profile local --profile s3 up --build
```

SeaweedFS refuses to start while `AWS_ACCESS_KEY_ID` or `AWS_SECRET_ACCESS_KEY` is blank, and its log
says how to make the secret (`openssl rand -hex 32`). `FILES_ACCESS_KEY` and `FILES_SECRET_KEY`, the
names `deploy/.env.example` uses, work in their place. Without the `s3` profile neither key is needed.

To use your own S3-compatible server or AWS S3, set the same variables without the profile, with
`CUSTODIAL_S3_ENDPOINT` naming your server (unset for AWS). No Hugging Face account or token is involved
on either backend.

My files and chat uploads are on by default. My files needs only a store, any value of
`CUSTODIAL_STORAGE_BACKEND` (compose sets `local`). Uploads need the CSAM scan decision that
`.env.example` makes explicit (see File uploads below), because every upload is refused without one.

**Files are sealed from the first start.** Writes are sealed to their owner's age key only when
`CUSTODIAL_SEAL_WRITES=true` (`sealWritesOn` in `web/src/lib/chat/server/storage/custodialStorage.ts`), and
sealing needs a master key (`masterSet` in `web/src/lib/chat/server/storage/custodialCrypto.ts`). Compose
does both on the first start, here and in `deploy/`: its `master-key` service writes an age post-quantum
identity to `keys/master.json` beside `compose.yaml` and never replaces it, and web and the worker seal every
new file to it, on the `files` volume or in a bucket. **Back up `keys/` yourself**, apart from the backups
(What to keep safe, below): `down -v` leaves it and `backup.sh` does not copy it, and without it no sealed
file opens. Files written before an upgrade that brought the key stay plaintext and readable. A chat attachment
the store does not take goes to Postgres, sealed the same way; if it can't be sealed, Alpha refuses it.

**Keep write access to the file store to Alpha alone.** Before it seals a file, Alpha checks that the owner's
public key in the store matches their key object, and refuses the write if it does not (the log line's `event`
is `custodial-seal-refused`). With AWS KMS as the master (`CUSTODIAL_MASTER_KMS_KEYS`), the check covers the
key object too. With an age master, `keys/master.json` or your own, it relies on the store: sealing keeps files
from someone who can only read the store, not from someone who can write to it.

To keep files in plaintext, set `CUSTODIAL_SEAL_WRITES=false` in `.env`. To use a master of your own
instead, generate an age identity, name it in `.env`, and make it the active one. `keys/master.json` is then
ignored, so do it before the first upload, or keep that file's identity in `CUSTODIAL_MASTER_IDENTITIES`
beside yours: the files already sealed to it open only with it.

```sh
age-keygen -pq        # prints AGE-SECRET-KEY-PQ-1...; keep it somewhere safe, losing it loses the files
```

```
CUSTODIAL_SEAL_WRITES=true
CUSTODIAL_MASTER_IDENTITIES={"k1":"AGE-SECRET-KEY-PQ-1..."}
CUSTODIAL_MASTER_ACTIVE=k1
```

Turning sealing off later leaves already sealed files readable. Files written before you turned it on stay
plaintext. `storage-locations`, which links a person's own Hugging Face bucket as a second place for
their files, still turns on only with `HF_BUCKETS_TOKEN` and `HF_BUCKETS_REPO` set (`flagKeys.ts`, see the
table); without it My files shows your store alone.

**Chats are not sealed unless you opt in.** Sealing a person's chats to a key only they hold is off by
default (`history-key-enrollment` and `history-seal-writes` in the table above). To offer it, turn both on
and set a history MAC key, 32 or more random bytes in hex or base64, which the server uses to refuse a
forged earlier message in a sealed chat:

```
ALPHA_FLAGS=+history-key-enrollment,+history-seal-writes
CONVERSATION_HISTORY_MAC_KEY=<openssl rand -hex 32>
```

Nobody is sealed until they choose to be: each person makes their key in Settings → Account → Your key,
with a recovery key or a passkey, and from then on their new chats are sealed. Keep the MAC key safe with
the rest of `.env` (What to keep safe); without it a sealed chat cannot take a new turn. A person who holds
their own key loses two things the server can no longer read for them: memory notes are not loaded into
their turns (`memoryForTurn` in `web/src/lib/chat/server/memory/forTurn.ts`), and past-chat search is off
(`web/src/lib/chat/server/pastChatSearchGate.ts`). Turning the flags off later leaves sealed chats sealed.

## Expired guest data

The `worker` service deletes expired data once a day, at 03:00 UTC: guest conversations untouched for 30
days, guest files 30 days after upload, share links past `SHARE_LINK_DAYS`, and the other short-lived records `cleanupExpired` in
`web/src/lib/chat/server/db/cleanup.ts` lists. It also runs the health probes every minute. It runs web's
image with web's settings, keeps its schedule in the database (schema `pgboss`), and needs no cron and no
`CRON_SECRET`. A web on Vercel has no worker of its own: run one beside it (`deploy/aws/README.md`, "A worker
for a deployment that runs elsewhere"), since `web/vercel.json` registers no cron.

The `deploy/compose.yaml` stack runs the same `worker` service. A stack without one (web alone, off
Vercel) deletes nothing on its own, so run the worker beside web wherever it serves.

To confirm it ran, look for its lines in the worker's log:

```sh
docker compose logs worker | grep '\[worker\]\|\[cleanup\]'
```

`[worker] started` appears at start, and `[cleanup] daily cleanup finished` after each run, with `total` (rows deleted), `guestConversations`,
`guestFilesDeleted`, and `expiredConversations` (what the `conversation-expiry` flag's sweep deleted; with
that flag on, guest conversations are counted there instead of under `guestConversations`). A failed run logs `[cleanup] daily cleanup failed`, and the next day's run goes ahead.

## When a service crashes

Every long-running service in `compose.yaml` has `restart: unless-stopped`. When one crashes, is killed
for running out of memory, or the machine reboots, Docker starts it again by itself, with no compose
command, as long as the Docker daemon starts at boot (`systemctl enable docker` on most Linux
distributions). Only `docker compose stop` or `down` keeps a service down. The one-shot `agent-init`
runs once per `up` and is not restarted.

A service that is still running but no longer answers is restarted too. The `heal` service
([deunhealth](https://github.com/qdm12/deunhealth), MIT) follows Docker's health events and restarts a
container once its healthcheck turns it `unhealthy`, if the container carries the
`deunhealth.restart.on.unhealthy` label (`x-heal` at the top of `compose.yaml`). Every service whose
healthcheck reads only its own process carries it: the database, the model servers, search, the sandbox
and its proxy, Datasette and the worker. `heal` never mounts the Docker socket. It goes through
`heal-proxy`, a second sockguard whose policy (`sockguard-heal.yaml`) allows listing containers, reading
events and restarting one, and refuses every other call. `docker compose logs heal` shows each restart:

```
container alpha-db-1 (image postgres:17-alpine@sha256:...) is unhealthy, restarting it...
container alpha-db-1 restarted successfully
```

web does not carry the label. Its health is `GET /healthcheck`, which answers 200 only when the app can
serve a chat turn, so it also fails while the model provider is down, and a restart would take the pages
down and fix nothing. When web shows `(unhealthy)` in `docker compose ps`, check the provider first, then
`docker compose restart web`. To stop `heal` restarting anything, `docker compose stop heal`; the next
`up -d` starts it again.

Public CI kills llama and web with SIGKILL, then restarts the Docker daemon, and requires every service to
come back healthy on its own (`.github/selfhost-crash-restart-smoke.sh`). It also wedges the database's
healthcheck without stopping its container, and requires `heal` to restart it through `heal-proxy`, and
`heal-proxy` to refuse a container create (`.github/selfhost-heal-smoke.sh`).

## Alerts

Set `ALERT_URL` in `.env` to a URL that takes a plain-text POST, and the stack tells you when it needs
you rather than waiting for you to look. An [ntfy](https://ntfy.sh) topic sends it to your phone, a
[Healthchecks](https://healthchecks.io) check's `/fail` URL emails you, and any chat webhook that
accepts text works too.

- `update.sh` posts one line whenever it fails: a release that would not start and was rolled back onto
  its backup, a rollback that did not come up, a backup or a pull that failed, a full disk. A good update
  posts nothing.
- `backup.sh` posts when a backup, its push to the restic repository or the weekly restore check fails,
  and warns while `keys/master.json` has no copy off this machine (Off this machine, below).
- `docker compose --profile monitor up -d` adds `monitor`
  ([Gatus](https://github.com/TwiN/gatus), Apache-2.0). It asks web's `/healthcheck` every 30 s and
  posts once that has failed twice in a row, then again when web answers. Since `/healthcheck` also
  fails while the model provider is down, a dead provider reaches you as well. Its checks are in
  `../deploy/gatus.yaml`, shared with the image-only stack; add an endpoint there to check more, such as
  your certificate's expiry.

All of them run on this machine, so a machine that is down, or has lost its network, sends nothing. Only a
check from somewhere else notices that, such as a Healthchecks check pinged by a cron job on another
machine, which alerts when the pings stop.

Public CI starts a receiver, runs `update.sh` where it must fail and starts `monitor` with no web, and
requires both posts to arrive (`.github/selfhost-alert-smoke.sh`). `deploy/update.test.sh` requires
a rolled-back update to post, and a good one not to.

### Pinned images

Every image `compose.yaml` pulls is pinned by digest, Postgres (`postgres:17-alpine@sha256:...`) included,
so the same `up` runs the same bytes until this repository moves the pin. Dependabot opens a pull request
when a pinned tag's image changes, Postgres within its major only (`.github/dependabot.yml`); once it merges, the next `git pull` and
`docker compose up -d` bring the new image. `POSTGRES_IMAGE` and the other `*_IMAGE` settings in `.env`
replace a default, with whatever pin you give them.

### Logs

Docker keeps each container's output in a json-file log. Every service caps it at five files of 20 MB, so
a container's log never passes 100 MB and the oldest lines go first. Change the cap in `.env`, then run
`docker compose up -d`, which recreates each container with it:

```sh
LOG_MAX_SIZE=50m   # one file's size
LOG_MAX_FILE=3     # how many files Docker keeps
```

`docker inspect --format '{{json .HostConfig.LogConfig}}' alpha-web-1` shows a running container's cap.

`GET /api/version` says which build is serving: the release version, the commit the image was built from,
and the edition (`selfhost` or `hosted`), for example after an upgrade:

```sh
curl -s http://localhost:3000/api/version
```

## Back up and restore

`backup.sh` writes one directory, by default `backups/<UTC time>/` beside this file (git and the image
build both ignore it):

```sh
./backup.sh                 # or ./backup.sh /path/to/backups/today
```

It holds `db.sql.gz`, a `pg_dump --clean --if-exists` of the database taken while the app serves (all
but the worker's job queue, schema `pgboss`, which the worker sets up again when it starts), and a
tarball of each of these volumes the stack has: `files`, `objects` (the `s3` profile), `agent-secrets`
and `agent-data` (the `sandbox` profile). The services that write to those volumes stop for the seconds
the copy takes, then start again. The `models` volume is not copied: the model downloads again. A copy
that stays on this machine goes with it, so send them elsewhere every night (Off this machine, below).

To restore, start a fresh stack from the same release with the profiles you run, then load the backup:

```sh
docker compose --profile local down -v          # deletes every volume of this stack, the model cache too
docker compose --profile local up -d --wait
./restore.sh backups/20261122T030000Z
```

`restore.sh` loads the dump with `psql --single-transaction -v ON_ERROR_STOP=1`, so a failed restore
changes nothing in the database. It replaces each volume it has a tarball for, and refuses to start when
the backup holds a volume the running stack lacks (add that profile and run it again). It needs the same
`.env` the backup was taken under. The self-host CI's `smoke` job runs this round trip on every pull
request: a guest conversation and a file in the `files` volume, `backup.sh`, `down -v`, `up`,
`restore.sh`, then the conversation and the file must come back unchanged
(`.github/selfhost-restore-smoke.sh`). The `backup-selfhost` job runs the commands above as written, with a
guest's conversation, an account's conversation and a document the account uploaded, and the stored IP
pepper must come back too, so per-address limits carry over (`.github/selfhost-backup-walk.sh`).

A chat someone deletes, or an account and its chats, stays in every backup taken before, until that
backup is deleted. `backups/` keeps each one until you delete it, unless a restic repository is set (Off
this machine, below): then this machine keeps the newest three and the repository's monthly snapshots
hold a copy for up to a year. On a self-host the delete dialog tells people a copy can stay in backups.
To keep fewer, lower `ALPHA_BACKUP_KEEP_LOCAL` and `RESTIC_FORGET`.

### Off this machine

`backup.sh` hands each backup to [restic](https://restic.net) (BSD-2-Clause) once `.env` names a
repository, and a timer takes one every night and checks once a week that the newest restores. Install
restic on the host (`apt install restic`), then add to `.env`:

```sh
RESTIC_REPOSITORY=sftp:backup@backup-host:/srv/alpha   # any restic repository: s3:, b2:, rest:, a path
RESTIC_PASSWORD=...                                     # openssl rand -hex 24; keep a copy apart from the repository
ALERT_URL=https://ntfy.sh/your-topic                    # optional: failures reach you (Alerts, above)
```

A backend that needs credentials of its own (S3, B2) reads them from a file named by `RESTIC_ENV_FILE`,
which only restic sees, so they never mix with the stack's settings in `.env`. The first backup creates
the repository. Then install the timers, which run as whoever owns `.env`:

```sh
sudo ./backup.sh --install-timer
systemctl list-timers 'alpha-backup*'
sudo systemctl start alpha-backup      # take one now rather than waiting for the night
```

- **Every night** (`alpha-backup.timer`, 03:30 plus up to 30 minutes) `backup.sh` writes `backups/<UTC
  time>/` as above, pushes it to the repository as a snapshot, and keeps only the newest three here
  (`ALPHA_BACKUP_KEEP_LOCAL`). It waits for a running `update.sh` to finish first, and an update waits for
  it.
- **Every Sunday** (`alpha-backup-check.timer`) `backup.sh --check-restore` thins the repository to 7
  daily, 5 weekly and 12 monthly snapshots (`RESTIC_FORGET` changes that), runs `restic check`, restores
  the newest snapshot, and loads it with `restore.sh` into a stack of its own, `alpha-restore-check`,
  with only a database. The restored database must hold as many conversations and accounts as it did when
  the backup was taken, and the account conversation touched least recently must read back unchanged.
  The throwaway stack is removed afterwards. The serving stack is not touched.
- Any failure of either is posted to `ALERT_URL` in one line, as `update.sh` posts its own, and is in
  `journalctl -u alpha-backup -u alpha-backup-check`.

To restore on a machine that has lost everything, put `.env` and `keys/` back first, from where you keep
them, start a fresh stack, and restore the newest snapshot:

```sh
docker compose --profile local up -d --wait
RESTIC_REPOSITORY=... RESTIC_PASSWORD=... restic restore latest --target /tmp/alpha-restore
./restore.sh "$(dirname "$(find /tmp/alpha-restore -name db.sql.gz)")"
```

The repository never holds `.env`, `RESTIC_PASSWORD` or `keys/`: `backup.sh` copies none of them, so
whoever reaches the repository still cannot open it or a sealed file. Keep those apart from it and from
each other, as the table below says. Every run also warns, on its output and at `ALERT_URL`, that
`keys/master.json` has no copy off this machine, until you copy it (`sudo cat keys/master.json`: the
`master-key` service writes it as root) and set `MASTER_KEY_OFFBOX` in `.env` to the value the warning
prints. **That setting is your word that a copy exists, not a check:** `backup.sh` cannot see the copy, and
any value that matches stops the warning. The value names this key file by inode and modification time,
so a key made again, on a new install or after `keys/` was deleted, warns again until you copy that one.

The self-host CI's `backup-offbox` job installs the timers as above against a repository on the runner,
runs the nightly backup and the weekly check, destroys the stack and its local backups, restores from the
repository alone and reads both conversations and the document back
(`.github/selfhost-backup-walk.sh`). A backup to a repository it cannot reach and a check with the wrong
password must each post to `ALERT_URL`.

### What to keep safe

| What | Where | What you lose without it |
| --- | --- | --- |
| The database | `db.sql.gz` from `backup.sh` | Every account, conversation, setting and workspace. |
| People's files | `files.tar.gz`, or `objects.tar.gz` on the `s3` profile | Every file in My files and every chat upload. Each person's file key lives here too, under `_keys/`. |
| The master key | `keys/master.json` beside `compose.yaml`, which the first start writes, or `CUSTODIAL_MASTER_IDENTITIES` in `.env` when you set your own; `backup.sh` copies neither, and warns until `MASTER_KEY_OFFBOX` says you copied it | With sealing on, every sealed file: each person's file key is encrypted to this master, and there is no other copy. |
| `RESTIC_PASSWORD` | `.env` only | Every snapshot in the restic repository: restic encrypts them with it and cannot open them without it. |
| `BETTER_AUTH_SECRET` | `.env` only | Everyone is signed out, guests without a saved conversation start over, a linked Hugging Face bucket asks to be reconnected, the tokens kept from a Google, GitHub or Hugging Face sign-in can't be read until that person signs in again, which still works (`storedSignInTokens.ts`), and every server people added in Settings → Connectors stops being offered until they add its token again; the log says why (`sealedSecret.ts`). |
| `CONVERSATION_HISTORY_MAC_KEY` | `.env` only, and only if you turned chat sealing on | No sealed chat can take a new turn: each turn's history is checked against it (`sealedTurn.ts`). |
| `agent-secrets` | `agent-secrets.tar.gz`, `sandbox` profile only | Nothing lasting: delete it and `agent-token`, and the next start makes a new key (see Code sandbox). |

Keep `.env` in a password manager or another place apart from the backups. A copy of the backups plus
`.env` is everything: whoever holds both can read every file, sealed or not. The same goes for
`keys/`: **a backup job that copies the master key and the database or files to the same place
undoes the sealing**, so send them to separate destinations.

## Upgrade

Web applies the database migrations every time it starts (the image's start,
`web/scripts/serve.mjs`), and they only go forward: starting an older release does not undo them. So every
upgrade begins with a backup, and rolling back means the older release plus that backup.

On the published image, `./update.sh` does all of that in one command. It runs plain `docker compose`, so
`.env` names the files and profiles you start with:

```sh
COMPOSE_FILE=compose.yaml:compose.release.yaml
COMPOSE_PROFILES=local                 # and any other profile you run, comma-separated
ALPHA_UPDATE_CHANNEL=preview           # every release is a preview for now; the default takes X.Y.Z only
```

```sh
./update.sh --check                    # the release it would move to, and what each one up to it asks of you
./update.sh                            # back up, move, and put the old release back if the new one fails
sudo ./update.sh --install-timer       # every hour, as the checkout's owner; journalctl -u alpha-update
```

It is deploy's updater: `update.sh` here links to `../deploy/update.sh`, and `../deploy/README.md`,
"Upgrade by itself", describes each run. It verifies the new tag's image with cosign and pins that digest
in `ALPHA_IMAGE`. Then it checks out the tag's files and stops everything but the database. It runs
`./backup.sh` and starts the new release, which migrates. If web does not report the new version within ten
minutes, it restores the backup on the old release. It prints each release's upgrade notes, but read them
and compare `.env.example` with your `.env` for new keys anyway. A stack built from source is refused,
because no signed image matches it.

On a release from before `update.sh` was in this directory, copy it in once. It keeps itself across
checkouts after that:

```sh
git fetch origin main && git show FETCH_HEAD:deploy/update.sh > update.sh && chmod +x update.sh
```

From source (`compose.yaml` alone), upgrade by hand:

1. Read the release notes for each version between yours and the new one, and compare `.env.example`
   with your `.env` for new keys. A stack started with `--profile agent` starts with `--profile sandbox`
   from now on ("Code sandbox (demo)", above).
2. `./backup.sh`
3. `git fetch --tags && git checkout <tag>`, then `docker compose --profile local up -d --build`.
4. `SMOKE_NO_UP=1 ./smoke.sh` sends one guest turn to the running stack.

Releases are tags (`v0.3.0-preview.N` for now), each with a signed image on GHCR. `main` can change on any
commit, so pin a tag, or `git checkout <commit>` to choose when you move.

To roll back, go back to the previous tag or commit (or `ALPHA_IMAGE`), then restore the backup from
step 2 into a fresh stack, as above:

```sh
docker compose --profile local down -v
git checkout <previous tag>
docker compose --profile local up -d --build --wait
./restore.sh backups/<the backup from step 2>
```

Anything written after that backup is lost. The image-only stack in `../deploy/` upgrades the same way;
its README has the commands.

Migrations are expand-only. CI fails a pull request whose migration drops, renames or retypes something the
release before still reads, or adds a required column without a default. Such a change ships over two
releases: the first adds the new shape, and the second, labelled `migration-contract`, removes the old one
(`.github/workflows/migrations.yml`).

The self-host CI's `upgrade-selfhost` and `upgrade-deploy` jobs run these steps on every pull request,
from `v0.3.0-preview.6` to the pull request's build: a guest's conversation and a signed-in account's
must read back unchanged, every migration must be applied once, and the old `.env` must still boot
(`.github/selfhost-upgrade-walk.sh`). The `Self-host update.sh` workflow installs the newest release in
this directory on the published image, holding a guest's and an account's conversation. It copies
`update.sh` in, as above, and requires that `update.sh` moves the stack to the pull request's build without
a rollback, keeps both conversations and answers a guest. A second run of the release's own `update.sh`
must then find nothing newer (`.github/deploy-update-walk.sh`).

## Use a service you already run

Every service the stack bundles or calls can be one you already run, set in `.env` with no change to
`compose.yaml`:

| Service | `.env` keys | Without them |
| --- | --- | --- |
| The model | `OPENAI_BASE_URL`, `OPENAI_API_KEY` | `llama` with the `local` profile (block A of `.env.example`) |
| Postgres | `DATABASE_URL`, and `BUNDLED_DB=0` so the bundled one does not start | `db`, Postgres 17 in the `db` volume |
| File storage | `CUSTODIAL_STORAGE_BACKEND=s3` and `CUSTODIAL_S3_*` (block S) | the `files` volume |
| Search reranker | `RERANK_ENDPOINT_URL` | none, or `rerank` with the `rerank` profile |
| Embedder | `RAG_EMBEDDING_ENDPOINT_URL`, `RAG_EMBEDDING_MODEL` | none, or `embedder` with the `rag` profile |
| Safety screen | `GUARD_SHADOW_URL` | none, or `shieldstral` with the `safety` profile |
| Picture scanner | `CSAM_SCAN_PROVIDER`, `CSAM_SCAN_BASE_URL`, `CSAM_SCAN_TOKEN` | none |
| Moderation (Coop) | `COOP_URL`, `COOP_API_KEY` | none |
| Code sandbox | `SANDBOX_URL`, `AGENT_SERVICE_TOKEN` | none, or `agent` with the `sandbox` profile |
| Google connector | `GOOGLE_CONNECTOR_URL` | none, or `google` with the `google` profile |
| Your own data (Datasette) | `DATASETTE_MCP_URL` | none, or `datasette` with the `data` profile |

With your own Postgres, the app creates its tables there on first start, as it does in the bundled one.
`DATABASE_URL` takes the form `postgres://<user>:<password>@<host>:5432/<database>`; the user needs to
create tables in that database. `backup.sh` and `restore.sh` then skip the database, saying so, and
still copy and restore the file volumes: back that database up on its own server. Take that backup
at the same time as `backup.sh`, with nobody using the app between the two, and restore both from the
same moment. The database lists every stored file and who owns it, so a database from another moment
can point at files the restored volume lacks, or leave files that nothing points to.

## Move your install

A running install can move one piece to a place you run yourself and keep its data. Each move is a
script that takes a backup first (`backup.sh`), and each has a CI job that runs it on a stack holding a
guest's conversation, an account's conversation and an uploaded document, which must all read back after.

### Local model to a model provider

With the stack running on the `local` profile, give the provider's base URL and the model ids to offer
(the first is the default), with the key in `MODEL_API_KEY` so it stays out of your shell history:

```sh
MODEL_API_KEY=<your key> ./move-model.sh https://api.mistral.ai/v1 mistral-large-2512,mistral-small-2603
```

It backs up, checks that the provider's `/models` lists every id you named, writes `OPENAI_BASE_URL`,
`OPENAI_API_KEY` and `MODEL_ALLOWLIST` into `.env` (keeping the old file), restarts web and the worker on
the provider and stops the local model. The database is not touched: a conversation that named the local
model continues on the new default, and its earlier answers stay as they were. From then on start the
stack without `--profile local`. To undo, put the old `.env` back and start with `--profile local`.

CI: the `move-model-selfhost` job in `.github/workflows/selfhost.yml`.

### Bundled Postgres to your own

Make an empty database and a user that can create tables in it, then, with the stack running:

```sh
./move-db.sh 'postgres://<user>:<password>@<host>:5432/<database>'
```

It backs up, stops web and the worker, copies the database into yours in one transaction, and compares
every table's row count on both sides. Only when they match does it write `DATABASE_URL` and
`BUNDLED_DB=0` into `.env` (keeping the old file as `.env.before-move-<time>`), stop the bundled `db` and
start web and the worker on yours. A failure at any step leaves the stack running on the bundled
database. The host name is resolved from inside the stack's network, so a name your machine or the
compose network knows works.

The bundled `db` volume stays. To undo, put `.env.before-move-<time>` back as `.env` and run your usual
`up -d`; once you are sure, `docker volume rm <project>_db` frees the space. From then on back up the
database on its own server (see "Use a service you already run").

CI: the `move-db-selfhost` job in `.github/workflows/selfhost.yml`.

### Files volume to an S3 bucket

Fill in block S of `.env` (bucket, endpoint unless it is AWS, region and the key pair) and leave
`CUSTODIAL_STORAGE_BACKEND` unset, make sure the bucket exists (the `s3` profile's SeaweedFS makes its
own), then, with the stack running:

```sh
./move-files.sh
```

It backs up, stops web and the worker, copies every file into the bucket under the same paths with
[rclone](https://rclone.org) (MIT), and reads each one back to compare size and checksum. Only when every
file matches does it write `CUSTODIAL_STORAGE_BACKEND=s3` into `.env` (keeping the old file) and start
web and the worker on the bucket. A failure leaves files in the volume. The `files` volume stays; to undo,
put the old `.env` back and run `up -d`, knowing that files saved to the bucket since then are not in the
volume.

CI: the `move-files-selfhost` job in `.github/workflows/selfhost.yml`.

### Rotate the bucket's key

Web and the worker read the key pair in block S of `.env` once, when they start, so a new key means
restarting both. Nothing in `selfhost/` stands in front of web, so for the few seconds that restart takes
web answers nothing: a page load or a turn sent in that moment fails and has to be retried. Pick a quiet
moment. The steps keep the old key working until web and the worker run on the new one, so no read or
write of a file is refused because of the key.

With your own bucket (AWS S3, R2, B2 or any S3-compatible store):

1. In the provider's console, make a second key with the same access to the bucket. Leave the first one
   active.
2. Put the new pair in `.env` as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, keeping a copy of the
   old file.
3. Restart web and the worker on it, with the profiles you usually start:
   `docker compose --profile local up -d --no-deps --wait web worker`.
4. Upload a file in My files and download it.
5. Delete or deactivate the old key in the provider's console.

With the `s3` profile's SeaweedFS, which issues the key as well as holding the bucket:

1. Add a second key to the running SeaweedFS:

   ```sh
   NEW_KEY=alpha-$(openssl rand -hex 4); NEW_SECRET=$(openssl rand -hex 32)
   echo "s3.configure -access_key=$NEW_KEY -secret_key=$NEW_SECRET -user=alpha-rotated -actions=Read,Write,List,Tagging,Admin -apply" \
     | docker compose --profile s3 exec -T seaweedfs weed shell -master=127.0.0.1:9333
   ```

2. Put `$NEW_KEY` and `$NEW_SECRET` in `.env` as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.
3. Restart web and the worker on it:
   `docker compose --profile local --profile s3 up -d --no-deps --wait web worker`.
4. Upload a file in My files and download it.
5. Restart SeaweedFS on the new key, which drops the old one:
   `docker compose --profile local --profile s3 up -d --wait seaweedfs`. File reads and writes fail
   for the few seconds it takes to start, so do this in the same quiet moment.

CI: the `move-files-selfhost` job runs both sets of steps on a stack holding an uploaded document
(`.github/selfhost-key-rotation-walk.sh`), with SeaweedFS standing in for the provider's console in the
own-bucket steps. It downloads the document every quarter second through each step 3 and fails on any
refused download, and on an old key that still works once it is dropped or deleted.

## Every service a request passes through

With the files here unchanged and the local profile running, these are all the network services
involved:

| Service | Runs where | When |
| --- | --- | --- |
| `web`, the Alpha app (SvelteKit on Node) | your machine | every request |
| `db`, Postgres 17 | your machine | sessions, conversations, messages |
| `llama`, llama.cpp server | your machine | every model call: the answer, and the search decision |
| huggingface.co | Hugging Face | the `llama` and `rerank` containers' first start only, to download each GGUF |
| `rerank`, llama.cpp server with bge-reranker-v2-m3 | your machine | only with the `rerank` profile: every turn that searches, to score the pages it found |
| `seaweedfs`, SeaweedFS's S3 gateway | your machine | only with the `s3` profile and block S: every read and write of a person's files |
| api.openalex.org, export.arxiv.org, huggingface.co/api/models, `<lang>`.wikipedia.org, wikinews.org | third parties | only when a turn searches the web. The composer's search setting defaults to Auto, and the model decides whether to search. Turn search off in the composer to stop this. A turn sent over HTTP without a `webSearchMode` field never searches. |
| `sockguard`, `agent`, `agent-init` | your machine | only with the `sandbox` profile: the code sandbox's socket proxy, sandbox service and one-shot key maker. The sandbox containers it creates run on your Docker host. |
| icons.duckduckgo.com | DuckDuckGo, through the app's own `/api/favicon` route | to show the favicons of cited sources |

With profile B, the model calls go to the provider you set in place of `llama`.

The browser loads scripts, styles and fonts from the app only. An artifact preview, opened by the user,
can load code from cdn.tailwindcss.com, unpkg.com, cdn.jsdelivr.net and cdnjs.cloudflare.com inside
its sandboxed frame.

## Scanning the image

The app image runs on distroless Node (`gcr.io/distroless/nodejs24-debian13`): Node, glibc and CA
certificates, with no shell, package manager or coreutils. Its base images are pinned by digest in
`web/Dockerfile`.

A release is built only if Grype finds no high or critical vulnerability that has a fixed version,
in the image's own packages or in the Debian base. The release workflow's run summary lists every
finding, split into those with a fix and those without. A scan of your own, for example
`grype ghcr.io/currentai-org/alpha:<tag>`, will still report findings with no fix upstream yet, in
the libraries Node links against: OpenSSL, glibc and the GCC runtime. Each one is in the run summary, by package. The
repository's `.grype.yaml` lists any finding the release ignores, each with its reason.

With no shell in the container, run a command in it through Node, for example
`docker compose exec web node -p process.env.APP_SURFACE`. For a shell beside it, start a
throwaway container in its namespaces:
`docker run --rm -it --pid=container:<web container> --network=container:<web container> busybox sh`.

## What is not here yet

Before other people use your stack, read "Before you invite people" in `../deploy/README.md`.

- **Sign-in.** A fresh stack opens on the sign-in page. Which email
  sign-in it offers depends on the mail you set up (`mailer.ts`), checked in this order:
  1. `RESEND_API_KEY`: codes go through Resend's API. This is how our hosted Alpha sends.
  2. `SMTP_URL`: codes go through your SMTP server, from `SMTP_FROM`. Any provider's SMTP relay works.
  3. Neither: there is no way to deliver a code, so people create an account with an email address and a
     password (8 characters or more) and sign in with those. Nobody verifies the address, so sign-up
     closes after the first account, as in Open WebUI: create yours first, and the sign-in page then
     tells everyone else that sign-up is closed. Creating that first account takes the stack's setup
     code, which `deploy/setup.sh` prints and `deploy/first-sign-up-code.sh` prints again from `.env`, so
     someone who reaches the stack before you cannot take it. A script sends the code in the
     `x-alpha-setup-code` header of `/chat/api/auth/sign-up/email`. Sign-in with an existing account, and Google,
     GitHub, Hugging Face or your organisation's login when you set them up, still work.
     `ALPHA_OPEN_SIGNUP=true` in `.env` reopens password sign-up to anyone who can reach the stack, under
     any address. Keep the stack private then, or set up mail.
     Accounts made this way keep working after you add mail only through an email code, which then
     replaces the password form.
     Ten wrong passwords for one account pause password sign-in for it for 15 minutes.

  To make yourself an admin, put your address in `.env` as `ALPHA_ADMIN_EMAILS=you@example.org`, run
  `docker compose up -d`, then sign up or sign in with that address: the account gets the admin role as it
  signs in, and /admin opens. No SQL is needed. With no mailer nobody checks a typed address, so this works only
  for the first account to sign up, and only while sign-up is closed. Create yours before you set
  `ALPHA_OPEN_SIGNUP=true`, and make later admins on the admin's Members page (`/admin/users`).

  When someone leaves, an admin blocks them on the Members page (`/admin/users`): every session they hold
  ends at once, and no sign-in method lets them back in, while their chats stay. If they sign in through
  your organisation's login, deactivate them there too, then block them here: deactivation alone stops new
  sign-ins but leaves the session they already hold live until it expires. Delete on the same page also
  erases their chats, files and settings and then the account, and cannot be undone. An address on
  `ALPHA_ADMIN_EMAILS` can be neither blocked nor deleted until it comes off that list.

  Google, GitHub and Hugging Face sign-in need OAuth clients registered against your origin.

  Your organisation's own login (Keycloak, Authentik, Cognito, Entra or any OpenID Connect provider)
  is set from `.env` alone (`orgOidc.ts`). Register a client at your provider with the redirect URI
  `<PUBLIC_ORIGIN>/chat/api/auth/callback/org-oidc`, then set:

  | Variable | Open WebUI alias | What it is |
  | --- | --- | --- |
  | `OIDC_ISSUER` | `OPENID_PROVIDER_URL` | The issuer URL, or its `/.well-known/openid-configuration` URL. Must be `https` (plain `http` only on localhost). |
  | `OIDC_CLIENT_ID` | `OAUTH_CLIENT_ID` | The client id your provider issued. |
  | `OIDC_CLIENT_SECRET` | `OAUTH_CLIENT_SECRET` | That client's secret. |
  | `OIDC_PROVIDER_NAME` | `OAUTH_PROVIDER_NAME` | The name on the sign-in button. Default `SSO`. |
  | `OIDC_SCOPES` | `OAUTH_SCOPES` | Space- or comma-separated scopes. Default `openid email profile`. |
  | `OIDC_ADMIN_ROLES` | `OAUTH_ADMIN_ROLES`, with `ENABLE_OAUTH_ROLE_MANAGEMENT=true` | The claim values that make someone an admin, comma-separated, such as a group name. Unset, the login decides no roles. Open WebUI's names take effect only with `ENABLE_OAUTH_ROLE_MANAGEMENT=true`, and then default to `admin`. |
  | `OIDC_ROLES_CLAIM` | `OAUTH_ROLES_CLAIM` | The claim that carries them, a list or a comma-separated string. Default `roles`. A dotted path such as `realm_access.roles` reads a nested claim. |

  With `OIDC_ADMIN_ROLES` set, each sign-in through your login sets the admin role from the claim: a
  person whose claim carries one of the values becomes an admin, and one whose claim does not (or who has
  no such claim) loses admin at that sign-in. So removing someone from the group takes effect the next
  time they sign in. Ask your provider to put the claim in the ID token (Keycloak and Authentik have a
  "groups" mapper). An address on `ALPHA_ADMIN_EMAILS` stays an admin whatever the claim says, so you
  cannot lock yourself out by a group change. Only the admin role moves; operator and editor roles given
  on the Members page stay.

  The aliases let an Open WebUI install move over with its env file; where both names are set, ours win
  field by field. `OPENID_PROVIDER_URL` counts as the issuer only beside `OAUTH_CLIENT_ID`, because the
  Hugging Face provider reads the same variable. With issuer, client id or secret missing, the button is
  not offered and the log names what is missing. The app fetches the discovery document at startup; if
  that fails, it logs the provider and skips it, and every other sign-in method still works.
- **Moderation.** No safety classifier is configured, so nothing checks a message before the model sees
  it. That holds with `DEPLOY_ENV=production` too, because compose sets `ALPHA_EDITION=selfhost`, and the
  boot log then says `SELF-HOST, NO SCREEN`, so the gap is never silent (`guardGate.ts`,
  `selfHostWithoutScreen`). "A safety screen (optional)", above, runs one beside the stack. To screen every turn, name a classifier: the bundled pairing (a Shieldstral endpoint in
  `GUARD_SHADOW_URL`, which also screens pictures, and a Qwen3Guard endpoint in `QWEN3GUARD_URL`;
  `detectors/safetyScreen.ts`), or Zentropi S1 for text
  with `ZENTROPI_S1_ENDPOINT_URL` and `HF_TOKEN` (`detectors/s1.ts`); `s1-safety-judge` turns on by itself
  when both are set. A configured classifier turns the screen on, and `violence-recheck` and
  `support-signal-classifier` follow `GUARD_SHADOW_URL` as the sign that a screen is configured. Both call your
  `TASK_MODEL`, not the classifier, so on an S1-only stack `ALPHA_FLAGS=+violence-recheck,+support-signal-classifier`
  turns them on. With S1 selected, text goes to S1 alone, so a
  Shieldstral endpoint does not screen text then. Read `web/src/lib/chat/server/guardGate.ts` before you
  open this to the public. The boot log's `SELF-HOST, NO COOP` line is about Coop, the review service,
  which this directory does not run.
- **Status banner.** No incident banner and no "Status page" link (settings, a failed answer) show unless
  `STATUS_PAGE_URL` names your own Better Stack page; with it set, both lead there.
- **Embeddings.** Nothing is embedded unless `RAG_EMBEDDING_BASE_URL` (or a dedicated `*_ENDPOINT_URL`) names
  an embedder, so no text goes to Hugging Face; the features that use embeddings fall back without them.
  `--profile rag` runs one on this machine (Document RAG, above).
- **A CSAM scanner for file uploads.** Uploads are on by default (`ALPHA_EDITION=selfhost` stands in for
  `MULTIMODAL_ENABLED`, `multimodalConfigured` in `web/src/lib/chat/server/multimodalMode.ts`; set `MULTIMODAL_ENABLED=false` to turn them off) once you
  make a scan decision: name a CSAM hash-matching scanner (`CSAM_SCAN_PROVIDER`, `CSAM_SCAN_BASE_URL` and
  `CSAM_SCAN_TOKEN`; not part of this directory), which then checks every picture and refuses an upload it
  cannot check, or set `CSAM_SCAN=off`. `.env.example` sets `CSAM_SCAN=off`, so uploads work on first
  start: they are stored with no hash check (each picture logs a line saying so) and you take on detecting
  and reporting CSAM. Remove that line to keep uploads off until a scanner is named. `CSAM_SCAN=off` is honoured only
  when `ALPHA_EDITION` is set to something other than `hosted` (`csamScan.ts`; compose sets `selfhost`).
  PDF and DOCX are a third switch: `document-attachments` is on in self-host (`ALPHA_FLAGS=-document-attachments`
  turns it off). They are offered only while `multimodal` is also on
  (`documentAttachmentsGate.ts`), and their text is screened with the turn by whichever classifier
  Moderation (above) names; with none, it reaches the model unscreened like the rest of the turn.
- **The code sandbox** needs `SANDBOX_URL` and `AGENT_SERVICE_TOKEN` (the sandbox service in
  `sandbox/`, read by `agentServiceUrl` and `agentServiceToken` in `web/src/lib/chat/server/agentService.ts`).
  `--profile sandbox` starts one and sets both (Code sandbox (demo), above); together they turn the
  `one-chat-sandbox` flag on in self-host (its entry in `FLAG_KEYS` in `web/src/lib/chat/server/flagKeys.ts`), so
  no `ALPHA_FLAGS` entry is needed. With either one unset the flag stays off, and boot logs which is missing
  (`logSelfHostFlagPostureAtBoot` in `web/src/lib/chat/server/flags.ts`).
- **Document RAG and the full web search engine** need `RAG_ENABLED` with an embeddings endpoint, and
  `FIRECRAWL_API_KEY`. `FIRECRAWL_BASE_URL` points search and scrape at your own Firecrawl (AGPL, same v2
  API) instead of api.firecrawl.dev. With `--profile rerank`, RAG scores its top five passages
  with the bundled reranker and waits `RAG_RERANK_TIMEOUT_MS` (compose's 6000) for it: on 2 cores that takes 1.7 s
  at the median and 2.4 s at p95, and a safety screen on the same cores can double it, so keep it at 6000 there. A RAG rerank that misses it answers
  from the embedder's similarity ranking alone, without the reranker's relevance check. A passage is kept
  at `RAG_RERANK_MIN_SCORE` (compose's 0.005) when it also scores `RAG_RERANK_RELATIVE_RATIO` (0.05) of
  the best one: the reranker scores French, Spanish and German right passages lower than English ones, and
  on the committed eval set this kept 38 of 45 of them against 28 at the app's 0.02 alone, with none of 32
  questions about a similarly named organisation grounding on its page.
- **Read-aloud** posts to `READ_ALOUD_BASE_URL` + `/audio/speech`, any OpenAI-compatible speech endpoint (a
  base ending in `/v1`); unset, it uses the Hugging Face router and `HF_TOKEN`. With the base set, no Hugging Face token is needed, and a bearer is sent only if `READ_ALOUD_API_KEY` is set. `READ_ALOUD_MODEL` and `READ_ALOUD_VOICE` set the model and voice names your endpoint expects (one voice for every language); either unset sends the Kokoro value, and the Hugging Face route ignores both.
- **TLS.** The port is bound to 127.0.0.1, and over plain http cookies are sent without the Secure flag. Put a TLS
  proxy in front and set `PUBLIC_ORIGIN` to its https origin, which makes every cookie Secure. Set
  `ADDRESS_HEADER=X-Forwarded-For` and `XFF_DEPTH=1` too, so the per-address limits count each visitor and not
  the proxy; with no proxy leave both unset, since anyone could then forge the header. `../deploy/README.md`,
  "Behind a proxy", says more.
