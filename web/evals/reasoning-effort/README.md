# Reasoning effort on ordinary turns

Twelve prompts that need a web search (a release date, a price, opening hours, a rate decision),
sent through a running deployment's chat API by two guest sessions. The `default` arm chooses no
effort, so its turns send whatever the deployment's ordinary row in `loop/turnBudget.ts` sends. The
other arm chooses an effort in its settings (`low` unless the last argument says otherwise). The
arms are interleaved. Each prompt gets a fresh conversation,
deleted once the answer is in.

```sh
node web/evals/reasoning-effort/run.mjs https://your-deployment results.jsonl 3 mistral-large-2610 low
```

To compare a model's own default against an effort, run it against a deployment whose ordinary row
sets no effort, as the runs below did. Where the ordinary row sets an effort, the `default` arm sends
that effort too.

Each line of the output holds one turn's arm, prompt, wall time, answer length, the stream's event
types (a searched turn has `webSearch`) and the answer text. Grading is by reading: put each prompt's
two answers side by side and note which facts and citations one has that the other lacks.

## Mistral Large 4, alpha develop (2026-12-07)

Develop's ordinary row set no effort, so the unset arm reasoned at the model's own default. Web
search was on and every turn searched. Two runs, three rounds per arm each.

**Unset against low**, wall time read by the script:

| | unset | low |
|---|---|---|
| answered | 36/36 | 36/36 |
| wall p50 | 28.8 s | 14.8 s |
| wall p90 | 54.8 s | 25.9 s |
| slowest | 84.8 s | 41.5 s |
| turns over 30 s | 16 | 1 |
| answer length p50 | 4,004 chars | 1,432 chars |

**Unset against medium.** These times are the server's own `genElapsedMs` from develop's
`[turn] outcome` lines, joined on `request_id` to the `reasoning_effort` each `[request] sent`
line carried:

| | unset | medium |
|---|---|---|
| turns | 38 | 36 |
| timed out on the server | 0 | 0 |
| generation p50 | 30.6 s | 23.1 s |
| generation p90 | 71.8 s | 42.9 s |
| slowest | 101.8 s | 67.7 s |
| over 30 s | 19 | 12 |

**Answers read by hand.** Across the first run's 12 pairs, both arms gave the same facts and
citations on PostgreSQL, the Tour de France, the ECB, FOSDEM and the Paris–Geneva trains; Rust,
the Pi 5 and the Paris weather were answered from different sources. Three prompts carry a fact one
arm sometimes misses, counted per answer that arrived:

| Fact | unset, run 1 | low | unset, run 2 | medium |
|---|---|---|---|---|
| Leads with Mistral's newest release, the crash-simulation model | 1 of 3 (mentions it in 2) | 0 of 3 | 1 of 2 | 1 of 3 |
| Explains INSEE's two Lyon figures, municipal and total | 1 of 3 | 0 of 3 | 1 of 3 | 2 of 3 |
| Flags the Musée d'Orsay's Saturday late opening | 1 of 3 | 0 of 3 | 0 of 2 | 0 of 3 |

At three rounds these counts are small: low never gets the three facts, and medium gets them as
often as unset in the same run.
