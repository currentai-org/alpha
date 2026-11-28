# Run Alpha from the published image

`compose.yaml` here runs Alpha from a prebuilt image, so your machine builds nothing. It starts the
app, Postgres and a SeaweedFS file store, and talks to one OpenAI-compatible model endpoint you name.
To run a small model on the same machine, or to build from source, use `../selfhost/` instead.

## Pull and run

You need Docker with Compose v2.20 or newer (v2.24 for two web processes), and a model endpoint ending
in `/v1`. Put yours in place of the example URL:

```sh
cd deploy
sed -e "s|^BETTER_AUTH_SECRET=.*|BETTER_AUTH_SECRET=$(openssl rand -hex 32)|" \
  -e "s|^CONTRIBUTION_IP_PEPPER=.*|CONTRIBUTION_IP_PEPPER=$(openssl rand -hex 32)|" \
  -e "s|^FILES_ACCESS_KEY=.*|FILES_ACCESS_KEY=$(openssl rand -hex 16)|" \
  -e "s|^FILES_SECRET_KEY=.*|FILES_SECRET_KEY=$(openssl rand -hex 32)|" \
  -e "s|^OPENAI_BASE_URL=.*|OPENAI_BASE_URL=http://your-model-host:8000/v1|" .env.example > .env
docker compose pull
docker compose up -d
SMOKE_CHAT_PATH= ./smoke.sh   # waits for the app, then one guest chat turn, end to end
```

On a fresh CI runner against a stub model, the first answer came 27 to 36 seconds after the `sed`, most of
it the image pull. An empty
`OPENAI_API_KEY` is sent as `Bearer none`, which a keyless server ignores. To run two web processes from
the start, add the two lines from "More than one web process" below before the first `pull`.

A changed value in `.env` takes effect on the next `docker compose up -d`, which recreates the services
it changes.

Open http://localhost:3000. The app listens on 127.0.0.1 only. Before anyone else uses it, put a
TLS proxy in front, set `PUBLIC_ORIGIN` to its https origin and set `ALLOW_INSECURE_COOKIES=false`.

The server deletes expired guest data itself, once a day, with no cron: `../selfhost/README.md`
("Expired guest data") says what goes and how to confirm a run with `docker compose logs web`.

The image is `ghcr.io/currentai-org/alpha`, for linux/amd64 and linux/arm64. `compose.yaml` pins a
release tag (`0.3.0-preview.8`). <!-- x-release-please-version --> Other tags: `X.Y.Z` and `X.Y` for each release, `stable` for the newest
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
cosign verify ghcr.io/currentai-org/alpha:0.3.0-preview.8 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github.com/currentai-org/alpha/\.github/workflows/image\.yml@refs/(tags/v.+|heads/main)$'

gh attestation verify oci://ghcr.io/currentai-org/alpha:0.3.0-preview.8 --repo currentai-org/alpha
```

The first command passes only if the signature came from that workflow in this repository, run for a
version tag or for main. The second checks the provenance: which commit and which workflow run built
the image. Each platform image also carries an SPDX SBOM:

```sh
docker buildx imagetools inspect ghcr.io/currentai-org/alpha:0.3.0-preview.8 --format '{{ json .SBOM }}'
```

<!-- x-release-please-end -->

To pin what you verified exactly, set `ALPHA_IMAGE=ghcr.io/currentai-org/alpha@sha256:<digest>` in
`.env`. `cosign verify` prints the digest.

## Back up and restore

`../selfhost/backup.sh` backs this stack up too. Run it from here:

```sh
ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh
```

It writes `backups/<UTC time>/` here, with `db.sql.gz`, a `pg_dump` of the database taken while the app
serves, and `files.tar.gz`, the `files` volume that holds SeaweedFS's data, that is people's files. It
stops `web` and `files` for the seconds the volume copy takes. Keep copies somewhere other than this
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

## Upgrade

The app applies database migrations when it starts, and only forward: starting an older image does not
undo them. Back up first, every time.

1. Read the release notes for each version between yours and the new one. They name every database
   migration and every breaking configuration change in it.
2. Back up the database and the `files` volume, which holds SeaweedFS's data, that is people's files:
   `ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh` writes `backups/<UTC time>/` here, with `db.sql.gz` and
   `files.tar.gz`. It stops `web` and `files` for the seconds the volume copy takes.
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
