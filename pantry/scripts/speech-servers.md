# Two speech-to-text servers to swap

Both answer `POST /v1/audio/transcriptions` the way Alpha's dictation asks, so changing one for the other
is a change of address. [compare-speech.mjs](compare-speech.mjs) sends both the same recording. Versions,
digests and sizes were read from each registry on 2026-12-25.

|                    | whisper-asr-webservice                                                                      | whisper.cpp server                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Why                | Already the `transcribe` service in `deploy/compose.yaml`                                    | A different engine (C++ and ggml, no Python), and its image already holds a model      |
| Version            | v2.0.1                                                                                      | v1.9.6, commit `96ec4d9823e9d0211944172da35f9f29134af990`                             |
| Server licence     | [MIT](https://github.com/ahmetoner/whisper-asr-webservice/blob/v2.0.1/LICENCE)              | [MIT](https://github.com/ggml-org/whisper.cpp/blob/v1.9.6/LICENSE)                    |
| Model licence      | [MIT](https://github.com/openai/whisper/blob/main/LICENSE) (OpenAI Whisper)                 | the same                                                                              |
| Image              | `docker.io/onerahmet/openai-whisper-asr-webservice`                                         | `ghcr.io/ggml-org/whisper.cpp`                                                        |
| Digest, amd64      | `sha256:fd36d1c44e4509720b0c4c578e62b62d72b76be194a79a680958b2a548d4070b`                   | `sha256:4dfb768b5c2bbdffb327ef4cd9cb49e7e93e15762309c0fdc57c8bf387401deb`             |
| Digest, arm64      | the same: one digest covers both                                                            | `sha256:8f1d6016b751d506e98bd5369ca2fbeff77c16789f9827d4228a52ce5316a9bf`             |
| Compressed, amd64  | 853 MB, and the model downloads on the first start (145 MB for `base`)                      | 506 MB, model included                                                                |
| Languages          | many with `base`; English only with `base.en`                                               | English only with the `base.en` inside; another model has to be downloaded and mounted |

Neither server checks the model name in a request. Each runs the one model it was started with.

## Compare them

Start both with the same model, four threads and the same beam size, so the engine is what differs:

```sh
docker run -d --name speech-a -p 127.0.0.1:9000:9000 -v speech-a:/root/.cache \
  -e ASR_ENGINE=faster_whisper -e ASR_MODEL=base.en -e ASR_CPU_THREADS=4 -e ASR_BEAM_SIZE=5 \
  onerahmet/openai-whisper-asr-webservice@sha256:fd36d1c44e4509720b0c4c578e62b62d72b76be194a79a680958b2a548d4070b

docker run -d --name speech-b -p 127.0.0.1:9001:8080 \
  ghcr.io/ggml-org/whisper.cpp@sha256:4dfb768b5c2bbdffb327ef4cd9cb49e7e93e15762309c0fdc57c8bf387401deb \
  "whisper-server --host 0.0.0.0 --port 8080 -m models/ggml-base.en.bin -t 4 -bs 5 --convert --inference-path /v1/audio/transcriptions"

node pantry/scripts/compare-speech.mjs --expect "quick brown fox" --expect "lazy dog" \
  http://localhost:9000/v1 whisper-1 \
  http://localhost:9001/v1 base.en
```

On arm64, use the other whisper.cpp digest. Wait until `docker logs` shows each server listening. The
first start of `speech-a` downloads its model from huggingface.co; `speech-b` downloads nothing.

That model download is not pinned: the image is fixed by its digest, but the server takes whatever
`Systran/faster-whisper-base.en` holds on the day. The run below used a `model.bin` with sha256
`2a166925539a16005f14ff328359f9b9adb9dc4fb631bb3b227526862e93e2ef`, downloaded first and mounted.

The script fails if a server does not hear the words given with `--expect`. Without it, any words pass.

One difference remains: whisper-asr-webservice runs the model in 8-bit on a CPU and whisper.cpp in 16-bit.
Those are each server's defaults, so the times compare the servers as people would run them.

`--convert` matters for whisper.cpp: browsers record WebM or MP4, and without it the server reads neither.

## What it printed

Run on 2026-12-25 with the settings above, on four cores of an Intel Xeon at 2.10 GHz:

| Server                 | Transcript                                     | Seconds (three requests) | Median |
| ---------------------- | ---------------------------------------------- | ------------------------ | ------ |
| whisper-asr-webservice | "The quick brown fox jumps over the lazy dog." | 1.26, 0.61, 0.64         | 0.64   |
| whisper.cpp            | "A quick brown fox jumps over a lazy dog."     | 1.34, 1.09, 1.14         | 1.14   |

Both gave the same transcripts for the recording as WebM. This is three requests with one short synthesized
sentence on one machine. It shows that the swap works; it is too little to say which server is faster or
more accurate.

## The recording

`web/e2e/scenarios/fixtures/dictation-phrase.wav`, 3.5 seconds: espeak-ng, a speech synthesizer, reading
"The quick brown fox jumps over the lazy dog." It was made for Alpha's own tests, holds no person's voice
and is under this repository's licence. Pass `--file` to use another.
