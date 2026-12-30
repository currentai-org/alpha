# Off and On tests

Two of the [conformance tests](../spec/adapter-spec.md#conformance-tests-draft), run by hand for
[the demonstration release](../spec/adapter-spec.md#the-demonstration-release).

| Test | Passes only if                                                                               |
| ---- | -------------------------------------------------------------------------------------------- |
| On   | A scripted chat turn is answered with the block's own service, and Alpha records that it was |
| Off  | Scripted turns are answered, not one request reaches the service, and no answer cites it     |

They cover `inference.llama-cpp` and `search.searxng`. The result file lists the profile's other blocks as not
covered.

## How it knows

A recorder (`recorder.mjs`) stands between Alpha and the service and notes every request. `on-off.mjs` sends the
turns, then reads the recorder.

- **On, llama.cpp:** the request carried this turn's marker, the text shown is text the service returned, and the
  model and address Alpha recorded are the ones that answered. A chat title written by the service does not count,
  even beside an answer from another server with the same model name.
- **On, SearXNG:** the answer cites, as a SearXNG source, a page the service returned.
- **Off** also goes on with the chats On left behind, as a person would, and keeps watching for 10 seconds.
- **Off, SearXNG** also fails if an answer cites a SearXNG source while the recorder saw nothing: that search went
  round the recorder.

Off passes only if On passed first through the same running recorder. Without that, silence could mean the
recorder was never in the way.

A test that could not run is written as `not_run` with the reason. The exit code is 0 for a pass, 1 for a fail,
2 for not run, which includes a result file it cannot read.

## Run it

You need the [self-host stack](../../selfhost/README.md), its `.env`, and Node 22. The recorder keeps message text
in memory, so use a test stack.

Keep a copy of your settings first: `cp selfhost/.env selfhost/.env.before-pantry`. Then, in `selfhost/.env`, point
Alpha at the recorders, and add the
[reranker's three lines](../../selfhost/README.md#web-search-with-sources-optional), because search cites nothing
without it:

```sh
OPENAI_BASE_URL=http://recorder-llama:8080/v1
SEARXNG_URL=http://recorder-searxng:8080
LOCAL_INFERENCE_INTERNAL_ADDRESSES=allow
```

```sh
cd selfhost
export COMPOSE_FILE=compose.yaml:../pantry/conformance/compose.yaml
export COMPOSE_PROFILES=local,rerank,searxng,recorders
docker compose up -d --build --wait
export PANTRY_EMAIL=you@example.org PANTRY_PASSWORD=...
SMOKE_NO_UP=1 SMOKE_EMAIL=$PANTRY_EMAIL SMOKE_PASSWORD=$PANTRY_PASSWORD ./smoke.sh   # creates the account
```

`inference.llama-cpp` is reached two ways: as the stack's own model, and as a server a person adds. To test the
second, add `http://recorder-llama:8080` under Settings, Local inference. Its model id is
`local:<endpoint id>:<model>`.

**On**, from the repository root:

```sh
run="node pantry/conformance/on-off.mjs --alpha http://localhost:3000 --out pantry/conformance/results/<date>.json"
$run --test on --block search.searxng --recorder http://localhost:9102
$run --test on --block inference.llama-cpp --recorder http://localhost:9101 \
  --model qwen2.5-1.5b-instruct --model local:<endpoint id>:qwen2.5-1.5b-instruct
```

**Off.** Switch both blocks off in `selfhost/.env`, and restart only Alpha, so the recorders keep running:

```sh
OPENAI_BASE_URL=http://other-model:8080/v1
MODEL_ALLOWLIST=other-model
SEARXNG_URL=
ALPHA_FLAGS=-local-inference
```

```sh
(cd selfhost && docker compose up -d --no-deps --wait web worker)
$run --test off --block search.searxng --recorder http://localhost:9102
$run --test off --block inference.llama-cpp --recorder http://localhost:9101
```

`compose.yaml` here puts both services on a network Alpha is not on, so nothing can go round the recorder. If the
public search engines refuse your machine, add `compose.stand-in-web.yaml` to `COMPOSE_FILE` and say so with
`--note`.

## Shut it down

The containers restart by themselves, also after a reboot, until you take them down. In the shell where you set
`COMPOSE_FILE` and `COMPOSE_PROFILES`, since without them `down` misses containers:

```sh
cd selfhost
docker compose down
mv .env.before-pantry .env
unset COMPOSE_FILE COMPOSE_PROFILES PANTRY_EMAIL PANTRY_PASSWORD
```

`down` keeps the volumes, so the next run starts with the same account, chats and models. To delete them too, run
`docker compose down -v` in its place. That deletes the `pantry-conformance_*` volumes: the test stack's accounts,
chats and uploaded files, and the downloaded models unless `LOCAL_MODELS_DIR` keeps them elsewhere. Never run it after
the `unset`, because it would then delete your own stack's volumes. Neither command removes `selfhost/keys/`, which
your own stack also uses, or the images.

Without a copy of `.env`, undo it by hand: put `OPENAI_BASE_URL`, `MODEL_ALLOWLIST` and `SEARXNG_URL` back, and take
out `LOCAL_INFERENCE_INTERNAL_ADDRESSES`, `ALPHA_FLAGS=-local-inference` and the reranker's three lines, unless you
had them before.

## Results

[2026-12-25](results/2026-12-25.json): On and Off passed for both blocks, on Alpha's published
`0.3.0-preview.51` image. SearXNG was the real one, but searched a stand-in for the web, so that run does not show
that public search engines answer it.

**The flag alone does not switch llama.cpp off.** `ALPHA_FLAGS=-local-inference` stops only the servers people add.
With `OPENAI_BASE_URL` still naming llama.cpp, Off failed: requests kept reaching it. A profile that turns
`inference.llama-cpp` off has to change that variable too, and the resolver does not say so.

## Its own tests

They use small fake servers, with no Docker and no network:

```sh
cd web && CI_HERMETIC=true npx vitest run --project=server-fast src/lib/pantry/conformance.spec.ts
```
