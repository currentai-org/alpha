# Run Alpha from the published image

`compose.yaml` here runs Alpha from a prebuilt image, so your machine builds nothing. It starts the
app, Postgres, a SeaweedFS file store and web search with sources (SearXNG and a CPU reranker), and
sends turns to one OpenAI-compatible model provider you name. It needs 2 GB of free RAM, 2 CPUs and
about 10 GB of disk.
To run a small model on the same machine with no provider at all, or to build from source, use
`../selfhost/` instead.

## Set up and run

You need Docker with Compose v2.20 or newer (v2.24 for two web processes), `openssl`, and a key from
a model provider whose API ends in `/v1`:

```sh
cd deploy
./setup.sh
docker compose up -d --wait
SMOKE_CHAT_PATH= ./smoke.sh   # one guest chat turn, end to end
```

`setup.sh` asks three things first: what may leave this machine, which accounts you already have, and
whether you will pay a provider. A fourth decides uploads: off, on with no CSAM scan (you then own detecting
and reporting it), or on and checked by a hash-matching scanner you run. With no terminal to ask on and no
`ALPHA_UPLOADS`, uploads stay off, and `.env` says so. Then it reads this machine's CPUs and memory, which only rule choices on
this machine in or out, and recommends one choice per piece from [`features.json`](features.json): what
it costs, where your data goes, and what is lost for each piece it leaves off or that doesn't fit. Accept
it, or press `c` to choose each piece. It writes `.env` with fresh random secrets and never overwrites one.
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
| `publicai` | `https://api.publicai.co/v1` | `swiss-ai/apertus-v1.5-70b` (open source) | platform.publicai.co |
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

A changed value in `.env` takes effect on the next `docker compose up -d`, which recreates the services
it changes.

Open http://localhost:3000. The app listens on 127.0.0.1 only. Before anyone else uses it, put a
TLS proxy in front, set `PUBLIC_ORIGIN` to its https origin and set `ALLOW_INSECURE_COOKIES=false`.

## Web search with sources

A turn that searches the web cites a page only once a reranker has scored it as relevant to the
question; with no reranker the search still runs and the answer has no sources. `setup.sh` turns on the
`search` and `rerank` profiles (`COMPOSE_PROFILES=search,rerank` in `.env`): SearXNG searches the open
web with no key, and bge-reranker-v2-m3 (Apache-2.0) scores pages on CPU. Its GGUF, about 640 MB, downloads on the first start.
On fewer than 4 cores `setup.sh` gives it 6 documents of 300 characters a search, otherwise 12 of 600,
so it fits `RERANK_TIMEOUT_MS` (8 s). `ALPHA_SEARCH=off ./setup.sh` leaves both out.

To score pages somewhere other than this machine, drop `rerank` from `COMPOSE_PROFILES` and point the
reranker elsewhere, keeping `RERANK_MODEL=BAAI/bge-reranker-v2-m3`:

- Hugging Face's serverless inference, with your token: `RERANK_KIND=hf` and `RERANK_HF_TOKEN=hf_...`.
  Page text then goes to Hugging Face.
- A text-embeddings-inference endpoint of your own: `RERANK_ENDPOINT_URL=https://...` and
  `RERANK_ENDPOINT_TOKEN=...`. Remove `RERANK_SCORES=logits`, since TEI returns 0-1 scores.

Neither needs the small-box sizes, so remove `RERANK_MAX_DOCS` and `RERANK_DOC_CHARS` too.

## A safety screen

Out of the box no classifier screens a turn: the boot log says `SELF-HOST, NO SCREEN` and every turn
reaches the model unscreened. You own screening. Two classifiers screen every turn once named:

- **Shieldstral on this machine.** Mistral's Shieldstral-1.0-3B (Apache-2.0) on CPU, the `safety`
  profile. It holds about 4.5 GB on its own, so a machine with 4 CPUs and 6 GB: in CI that size screened
  each turn in 13 to 17 s. On 2 CPUs its checks miss their 10 s deadline and turns go on unscreened.
  `../selfhost/README.md`, "A safety screen", says which rules fail closed when it runs out of time. In
  `.env`, set `COMPOSE_PROFILES=search,rerank,safety` and `GUARD_SHADOW_URL=http://shieldstral:8080`.
- **An endpoint you run.** `GUARD_SHADOW_URL` takes any OpenAI-compatible server that serves
  `mistralai/Shieldstral-1.0-3B` (vLLM on a GPU, for example), with `HF_TOKEN` as its bearer key. Set
  `HF_TOKEN` even for a keyless server: unset, the screen sends `OPENAI_API_KEY`, your provider's key. Or
  Zentropi's S1 for text only: `ZENTROPI_S1_ENDPOINT_URL` and `HF_TOKEN`. No public provider serves
  either model today.

The server deletes expired guest data itself, once a day, with no cron: `../selfhost/README.md`
("Expired guest data") says what goes and how to confirm a run with `docker compose logs web`.

The image is `ghcr.io/currentai-org/alpha`, for linux/amd64 and linux/arm64. `compose.yaml` pins a
release tag (`0.3.0-preview.18`). <!-- x-release-please-version --> Other tags: `X.Y.Z` and `X.Y` for each release, `stable` for the newest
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

## Message limits

Each session, a guest's cookie or a signed-in session, may send `RATE_LIMIT` messages in any 60 seconds
(20 by default), across all its conversations. One address may send `RATE_LIMIT_IP_MULTIPLIER` times
that. Every send counts,
a refused one too. A send past the limit gets HTTP 429 with a JSON body whose `message` the chat shows,
for example `Too many messages: this chat allows 5 a minute. Send will work again in a moment.`, and
`retryAfterSeconds`. The counts live in Postgres, so they hold across web processes.

## Without a browser

`smoke.sh` is a worked example of a guest turn over HTTP. Both stacks serve the chat at the root, so run it as
`SMOKE_CHAT_PATH= ./smoke.sh`. `GET /api/models` lists the model ids. `POST /conversation` with `{"model": "<id>"}`
starts a conversation and returns its `conversationId`, and `POST /conversation/<id>` with a multipart
`data` field (`{"inputs": "...", "id": "<the parent message's id, or a new one for a first turn>", "is_retry": false, "newMessageIds": {"assistant":
"<another new id>"}}`) sends a message and streams the answer as one JSON object a line, ending in a
`finalAnswer`. Add `"webSearchMode": "auto"` to let the turn search the web; without it, it never searches. Keep the cookies between requests: they are the guest session. `POST /conversation/<id>/stop-generating` is Stop; the stream ends
with a `finalAnswer` that has `"interrupted": true`. `GET /api/conversation/<id>` reads the conversation
back, with each saved message. Send an `Origin` header naming this host, as `smoke.sh` does.

## Verify the image

`.github/workflows/image.yml` builds every image in this repository's CI. It signs each one with
[cosign](https://github.com/sigstore/cosign) keyless signing and records a build provenance
attestation. Check both before you run a new tag:

<!-- x-release-please-start-version -->

```sh
cosign verify ghcr.io/currentai-org/alpha:0.3.0-preview.18 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github.com/currentai-org/alpha/\.github/workflows/image\.yml@refs/(tags/v.+|heads/main)$'

gh attestation verify oci://ghcr.io/currentai-org/alpha:0.3.0-preview.18 --repo currentai-org/alpha
```

The first command passes only if the signature came from that workflow in this repository, run for a
version tag or for main. The second checks the provenance: which commit and which workflow run built
the image. Each platform image also carries an SPDX SBOM:

```sh
docker buildx imagetools inspect ghcr.io/currentai-org/alpha:0.3.0-preview.18 --format '{{ json .SBOM }}'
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
gh release download v0.3.0-preview.18 --repo currentai-org/alpha
cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json \
  --certificate-identity https://github.com/currentai-org/alpha/.github/workflows/github-release.yml@refs/tags/v0.3.0-preview.18 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum -c SHA256SUMS
```

<!-- x-release-please-end -->

The first check passes only if `SHA256SUMS` was signed by that workflow for that tag; the second checks
each file against it.

## Back up and restore

`../selfhost/backup.sh` backs this stack up too. Run it from here:

```sh
ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh
```

It writes `backups/<UTC time>/` here, with `db.sql.gz`, a `pg_dump` of the database taken while the app
serves, and `files.tar.gz`, the `files` volume that holds SeaweedFS's data, that is people's files. It
stops `web`, `worker` and `files` for the seconds the volume copy takes. Keep copies somewhere other than this
machine, and keep `.env` apart from them: `CONTRIBUTION_IP_PEPPER` and `BETTER_AUTH_SECRET` live only there.

To restore, start a fresh stack and load the backup into it:

```sh
docker compose down -v      # deletes the db and files volumes
docker compose up -d --wait
ALPHA_COMPOSE_DIR=. ../selfhost/restore.sh backups/<UTC time>
```

`../selfhost/README.md` ("Back up and restore") says what `restore.sh` checks. The self-host CI's
`backup-deploy` job runs these commands on every pull request, and two conversations, an uploaded document
and the per-address hashes must come back unchanged.

### Scheduled backups

The `backup` profile takes the same backup every day without you: a `pg_dump` of the database and a copy of
the `files` volume, in one archive encrypted with a passphrase, kept for a number of days on this machine
and, if you give it a bucket, in S3-compatible storage too. It is off unless you turn it on. Add `backup` to
`COMPOSE_PROFILES` in `.env` (after a comma, beside any profiles already there) and set two values:

```sh
COMPOSE_PROFILES=backup
BACKUP_PASSPHRASE=<openssl rand -hex 32>
DOCKER_SOCK_GID=<stat -c %g /var/run/docker.sock>
```

and run `docker compose up -d`. The other settings, with their defaults:

| Variable | Default | What it sets |
| --- | --- | --- |
| `BACKUP_SCHEDULE` | `0 4 * * *` | when, as cron in UTC (after the worker's 03:00 cleanup) |
| `BACKUP_RETENTION_DAYS` | `14` | archives older than this are deleted, here and in the bucket |
| `BACKUP_LOCAL_DIR` | `./scheduled-backups` | the directory on this machine that holds the archives |
| `BACKUP_S3_BUCKET` | unset | a bucket to upload each archive to as well; unset, none is used |
| `BACKUP_S3_ENDPOINT`, `BACKUP_S3_PROTO` | `s3.amazonaws.com`, `https` | the bucket's S3 endpoint, for R2, B2, MinIO or another |
| `BACKUP_S3_PATH` | unset | a prefix inside the bucket |
| `BACKUP_S3_ACCESS_KEY`, `BACKUP_S3_SECRET_KEY` | unset | a key that may list, write and delete in that bucket |

Each archive is `alpha-backup-<UTC time>.tar.gz.gpg`. To take one now rather than wait:
`docker compose exec backup backup`. `docker compose logs backup` shows each run.

**Keep `BACKUP_PASSPHRASE` apart from the backups**, in a password manager or on paper, together with a copy
of `.env`. Without it no archive can be opened, and anyone who holds both the passphrase and an archive holds
everyone's conversations and files. The backup service refuses to start without a passphrase, so nothing is
ever written unencrypted. A copy only on this machine protects against a bad upgrade or a deleted
conversation, not against losing the machine: for that, set a bucket. A key that can delete in the bucket can
also be used to delete your backups, so if that worries you, turn on the bucket's own versioning or object
lock as well.

How it runs: [docker-volume-backup](https://github.com/offen/docker-volume-backup) (MPL-2.0) keeps the
schedule, encrypts each archive (OpenPGP, with the passphrase), uploads it and deletes old ones. Before each
archive it runs `pg_dump` in the `backup-db` container, the dump `../selfhost/backup.sh` takes, then stops
`files`, `web` and `worker` for the seconds the volume copy takes (the containers carrying the
`docker-volume-backup.stop-during-backup=alpha` label) and starts them again. It reaches Docker only through
`backup-socket`, a sockguard proxy whose policy ([`backup-sockguard.yaml`](backup-sockguard.yaml)) allows
listing, stopping and starting containers and running the dump, and refuses creating any container. The
scheduled backup does not cover the agent profile's volumes; `../selfhost/backup.sh` does.

To restore, from this directory, with `gpg` installed:

```sh
# 1. The archive: from scheduled-backups/, or downloaded from the bucket with any S3 client.
./backup-unpack.sh scheduled-backups/alpha-backup-<UTC time>.tar.gz.gpg
#    It reads BACKUP_PASSPHRASE from the environment or .env, or gpg asks, and writes
#    backups/restore-alpha-backup-<UTC time>/ with db.sql.gz and files.tar.gz.
# 2. A fresh stack, under the same .env the backup was taken with.
docker compose down -v      # deletes the db and files volumes
docker compose up -d --wait
# 3. Load it.
ALPHA_COMPOSE_DIR=. ../selfhost/restore.sh backups/restore-alpha-backup-<UTC time>
```

The self-host CI's `backup-scheduled` job does this on every pull request: it takes a backup through the
profile, uploads it to an S3 stand-in, checks that the archive is encrypted and that one past the retention
is deleted, destroys the stack, restores from the copy downloaded from the bucket, and reads back the same
conversations, document and per-address hashes as `backup-deploy`.

Why this tool, among the maintained open-source ones:

| Tool | Licence | Database | Volumes | Encrypts | Retention | S3 and local | Fit |
| --- | --- | --- | --- | --- | --- | --- | --- |
| offen/docker-volume-backup | MPL-2.0 | runs our `pg_dump` before each archive | yes, stops writers while it copies | OpenPGP or age | days | both at once | one container with a schedule: chosen |
| restic | BSD-2-Clause | `pg_dump` piped in | yes | always (its repository format) | `forget --prune` policies | both | strongest format and deduplication, but no schedule or container stop of its own: a cron wrapper we would write and keep |
| pgBackRest | MIT | physical backups and WAL | no | yes | yes | both | Postgres only, needs WAL archiving set up in the `db` container; leaves people's files out |
| postgres-backup-s3 style images | MIT | `pg_dump` | no | GPG | days | S3 only (the best known is archived) | leaves people's files out and has no local target |

## Upgrade

The app applies database migrations when it starts, and only forward: starting an older image does not
undo them. Back up first, every time.

1. Read the release notes for each version between yours and the new one. They name every database
   migration and every breaking configuration change in it.
2. Back up the database and the `files` volume, which holds SeaweedFS's data, that is people's files:
   `ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh` writes `backups/<UTC time>/` here, with `db.sql.gz` and
   `files.tar.gz`. It stops `web`, `worker` and `files` for the seconds the volume copy takes.
3. Verify the new tag as above, then set it in `.env`: `ALPHA_IMAGE=ghcr.io/currentai-org/alpha:<version>`.
4. `docker compose pull && docker compose up -d`.
5. `SMOKE_CHAT_PATH= ./smoke.sh` sends one guest turn to the upgraded stack.

To roll back, set `ALPHA_IMAGE` back to the old tag and restore the backup from step 2 into a fresh
stack. Anything written after that backup is lost:

```sh
docker compose down -v      # deletes the db and files volumes
docker compose up -d --wait
ALPHA_COMPOSE_DIR=. ../selfhost/restore.sh backups/<the backup from step 2>
```

Keep `.env` safe apart from the backups: `BETTER_AUTH_SECRET` signs every session, and
`../selfhost/README.md` ("What to keep safe") lists what each piece protects.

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
newest three backups (`ALPHA_UPDATE_KEEP_BACKUPS`). Each step is recorded in `.update-state` before it
starts, so a run cut off by a reboot is finished or undone by the next one. It does not read the
release notes, so read them.

```sh
sudo ./update.sh --install-timer   # every hour, as the checkout's owner; journalctl -u alpha-update shows each run
./update.sh --check                # only say what it would do
```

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
