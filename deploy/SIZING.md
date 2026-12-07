# Sizing an Alpha deployment

How many people one deployment holds, and how big its database gets, from a measured load run and from
production's own aggregates. The serverless run below used a k6 harness that stays with the hosted
instance's own deploy files. The compose run uses the same k6 script, in `deploy/loadtest/`, run by
`.github/workflows/load.yml` on a pull request labelled `load-run` or by hand.

## What the run measured

k6 drove the PR's own Vercel preview on its own Neon branch, with the functions in fra1 beside the
database in eu-central-1. Each virtual user is a guest who opens a conversation, sends a turn, reads
the whole answer stream, waits 5 s and sends the next. Each level holds for 2 minutes after a 20 s
ramp, and only the hold is reported.

Turns used the preview's canned reply, with the screens stubbed, so no model ran. Everything else ran
for real: the session, the conversation load, the rate-limit counts, persistence and the stream. The
numbers measure the app and its database, never inference.

| Pass   | Users | Turns/min | Turn p50 | Turn p95 | First byte p95 | Errors | Peak DB connections |
| ------ | ----- | --------- | -------- | -------- | -------------- | ------ | ------------------- |
| bare   | 20    | 208       | 0.8 s    | 0.9 s    | 0.3 s          | 0%     | 8                   |
| bare   | 60    | 613       | 0.8 s    | 1.5 s    | 0.3 s          | 0%     | 15                  |
| bare   | 150   | 1,238     | 1.4 s    | 7.2 s    | 0.3 s          | 0%     | 22                  |
| seeded | 20    | 209       | 0.8 s    | 0.9 s    | 0.3 s          | 0%     | 22                  |
| seeded | 60    | 618       | 0.8 s    | 1.3 s    | 0.3 s          | 0%     | 22                  |
| seeded | 150   | 1,328     | 1.1 s    | 5.1 s    | 0.3 s          | 0%     | 29                  |

The seeded pass ran after the harness's seed script added 2,000 synthetic accounts and 10,000
conversations of four messages each. Peak connections for the seeded pass include connections left
over from the bare pass. There were no 429s and no 5xx at any level.

**The deployment held 150 users at about 1,300 turns a minute with no errors.** Each simulated user
sends a turn every 6 s or so, which is far faster than a person reads. A person sends perhaps one turn
a minute, so 1,300 turns a minute is on the order of a thousand people chatting at once. That
conversion is an estimate; the measured quantity is turns a minute. The run did not find the ceiling.

### Put the functions beside the database

An earlier run had the functions in iad1 and the database in Frankfurt. Every query crossed the Atlantic: the
settings read took 188 ms at p50, where it takes 6 ms beside the database. Each instance's 25 pooled
connections were then held long enough to queue. At 150 users, 31% of turns failed (43% before the
seed) and p95 hit k6's 120 s timeout. Same harness, same pool, same database size.

On Vercel, the build puts the functions beside the Neon host in `DATABASE_URL` unless
`FUNCTION_REGION` names a region (`web/src/lib/functionRegion.js`). For any other host, set
`FUNCTION_REGION` to the database's region.

## The compose stack on one host

`deploy/compose.yaml` on one GitHub-hosted runner (4 vCPU, 16 GB), with aimock as the model, so again no
inference ran. The same k6 script and guests, 3-minute holds. The load generator shares the runner's CPUs,
so the bend below is where this box bends, k6 included.

| Answers | Users | Turns/min | Turn p50 | Turn p95 | First byte p95 | Errors | Peak DB connections |
| ------- | ----- | --------- | -------- | -------- | -------------- | ------ | ------------------- |
| instant | 60    | 704       | 0.11 s   | 0.12 s   | 0.01 s         | 0%     | 1                   |
| instant | 150   | 1,759     | 0.11 s   | 0.12 s   | 0.01 s         | 0%     | 1                   |
| instant | 300   | 3,190     | 0.26 s   | 2.2 s    | 1.0 s          | 0%     | 1                   |
| instant | 600   | 2,947     | 7.3 s    | 10.8 s   | 5.2 s          | 0%     | 1                   |
| paced   | 60    | 549       | 1.6 s    | 1.6 s    | 0.02 s         | 0%     | 2                   |
| paced   | 150   | 1,359     | 1.6 s    | 1.8 s    | 0.15 s         | 0%     | 1                   |
| paced   | 300   | 1,685     | 5.7 s    | 8.2 s    | 3.3 s          | 0%     | 1                   |
| paced   | 600   | 1,601     | 17.3 s   | 19.7 s   | 10.2 s         | 2.0%   | 1                   |

"Paced" answers stream for about 1.6 s each (`deploy/loadtest/slow-model/`), because the repetition guard cut every one; the climb below uses whole answers of production's mean length. No turn was declined.
`PG_POOL_MAX` was unset, as the stack ships. At 20 and 60 users with instant answers, setting it to 10 made no
measurable difference (p95 125 ms against 126 ms).

Up to 150 users that stack answered every turn offered at full speed. At 300 turns queued, and at 600 it
answered fewer turns than at 300. Runs 46100795711 (levels) and 46109899970 (the climb).

### Where it bends, and why

The climb again, with `PG_POOL_MAX=10` and CPU sampled every few seconds (`deploy/loadtest/cpu-sample.sh`).
A container's 100% is one core. The runner's busy share counts all 4 cores, k6's included.

| Answers     | Users | Turns/min | Turn p50 | Turn p95 | First byte p95 | Errors | web CPU | db CPU | k6 CPU | Runner busy |
| ----------- | ----- | --------- | -------- | -------- | -------------- | ------ | ------- | ------ | ------ | ----------- |
| instant     | 150   | 1,749     | 0.13 s   | 0.21 s   | 0.06 s         | 0%     | 51%     | 39%    | 4%     | 27%         |
| instant     | 200   | 2,323     | 0.14 s   | 0.25 s   | 0.08 s         | 0%     | 66%     | 52%    | 5%     | 34%         |
| instant     | 250   | 2,851     | 0.18 s   | 0.71 s   | 0.31 s         | 0%     | 82%     | 64%    | 6%     | 42%         |
| instant     | 300   | 3,404     | 0.18 s   | 0.90 s   | 0.41 s         | 0%     | 93%     | 80%    | 6%     | 49%         |
| real-length | 150   | 990       | 3.9 s    | 4.3 s    | 0.08 s         | 0%     | 73%     | 45%    | 7%     | 37%         |
| real-length | 200   | 1,295     | 4.0 s    | 5.1 s    | 0.47 s         | 0%     | 91%     | 59%    | 8%     | 47%         |
| real-length | 250   | 1,456     | 4.5 s    | 8.8 s    | 2.9 s          | 0%     | 104%    | 69%    | 9%     | 53%         |
| real-length | 300   | 1,496     | 7.0 s    | 9.9 s    | 3.4 s          | 0%     | 111%    | 55%    | 10%    | 53%         |

CPU is the mean over each 3-minute hold. The database held 10 connections at every level, which is the pool.

**The knee is about 200 users with answers of production's mean length, and the limiter is the one Node
process.** From 250 users the web container uses a full core or more, which is the single JavaScript thread
plus Node's helper threads. Past that, added users add only waiting: throughput stops at about 1,500 turns a
minute, the first byte's p95 goes from 0.5 s at 200 users to 2.9 s at 250, and turns take twice as long by 300.
No turn failed. The rest of the box is not the limit: the runner is never more than 53% busy, k6 uses about
a tenth of a core, and db CPU falls from 250 users up.

Turns a minute is the number to size by. The earlier climb, whose answers the repetition guard cut at about
1.6 s, stopped at the same 1,500 turns a minute, but at 150 users: each of its users waited less for an answer,
so each sent more turns. A person sends perhaps one turn a minute, far slower than these users, so 1,500 turns
a minute is on the order of a thousand people chatting.

Instant answers cost the app much less per turn: about 51% of a core at 1,749 turns a minute, against 73% at
990 for real-length ones. They reach 300 users without a knee, while web climbs to 93% of a core.

- **Fixture.** aimock (`deploy/loadtest/aimock.compose.yaml`) with `real-model/`: 2,382 characters, close to the
  2,401-character mean of production's answers over 14 days, streamed after 0.8 s. Each answer is 596 tokens to
  the app, and aimock streams it in about 3 s, faster than production's mean of 10 s, so connections are held
  for less time than in production while the app's work per turn is the same. The mean, not the median of 561
  characters, because the app's work per turn grows with the tokens it streams, so sustained load follows the
  mean. The text repeats no 6-word span, and the repetition guard (`[loop-cut]`) cut 0 turns
  (`deploy/loadtest/count-loop-cuts.sh`).
- **Host.** One GitHub-hosted `ubuntu-latest` runner, 4 vCPU and 16 GB, with k6 on the same box. Image
  `0.3.0-preview.8`, `PG_POOL_MAX=10`, `RATE_LIMIT_IP_MULTIPLIER=0`. Run 46167667470.
- **Going past it.** More cores in one machine do not help, because one Node process uses one of them.
  Run more web processes: `compose.two-web.yaml` (below), or a second host. A faster core moves the knee
  up by roughly its speed.

### Two web processes

`compose.two-web.yaml` runs two web processes behind a Caddy proxy on the same port
(`docker compose -f compose.yaml -f compose.two-web.yaml up -d`). The same runner, fixture and holds as
above, `PG_POOL_MAX=10` in each process, the pull request's own build. CPU is the sum of both processes. Run 46170346996.

| Answers     | Users | Turns/min | Turn p50 | Turn p95 | First byte p95 | Errors | web CPU (both) | db CPU | Runner busy |
| ----------- | ----- | --------- | -------- | -------- | -------------- | ------ | -------------- | ------ | ----------- |
| instant     | 150   | 1,758     | 0.12 s   | 0.12 s   | 0.01 s         | 0%     | 55%            | 27%    | 25%         |
| instant     | 200   | 2,344     | 0.12 s   | 0.12 s   | 0.01 s         | 0%     | 68%            | 37%    | 31%         |
| instant     | 300   | 3,514     | 0.12 s   | 0.14 s   | 0.02 s         | 0%     | 107%           | 56%    | 46%         |
| instant     | 400   | 4,672     | 0.12 s   | 0.18 s   | 0.04 s         | 0%     | 131%           | 79%    | 61%         |
| real-length | 150   | 994       | 3.9 s    | 4.0 s    | 0.02 s         | 0%     | 75%            | 36%    | 34%         |
| real-length | 200   | 1,322     | 3.9 s    | 4.1 s    | 0.03 s         | 0%     | 96%            | 49%    | 45%         |
| real-length | 300   | 1,963     | 4.0 s    | 4.7 s    | 0.17 s         | 0%     | 148%           | 75%    | 69%         |
| real-length | 400   | 2,401     | 4.2 s    | 9.3 s    | 3.1 s          | 0.01%  | 171%           | 90%    | 81%         |

**Two processes move the knee with answers of production's mean length from about 200 users to about 300.** At
300 they answer 1,963 turns a minute at p95 4.7 s, where one process answered 1,496 at p95 9.9 s. At 400 the
first byte's p95 reaches 3.1 s and one turn in 7,202 failed, and the runner is 81% busy (92% at peak), so on
this 4-vCPU box a third process would compete with the database and k6 for cores. The repetition guard cut 0
turns. Past 300 users, add cores with the processes. Each process holds its own
`PG_POOL_MAX` connections, so ten processes at 10 fill stock Postgres's 100.

The processes act as one app (`deploy/loadtest/two-web-check.sh`, run 46132014021, image `0.3.0-preview.2`). One guest session's
turns were answered on both processes. The per-session limit refused the 21st turn in a minute while turns
alternated between them. A Stop that the proxy sent to the process not streaming cut the answer short.
Sessions, rate-limit counts and Stop markers are all kept in Postgres.

Two processes started together on an empty database raced each other's migrations, and Postgres refused a
duplicate `CREATE TABLE`. The overlay runs the migrations once in a `migrate` service that both processes
wait for. The climb is run 46128815421, image `0.3.0-preview.1`.

### Five hours at 20 users

The same stack, instant answers, `PG_POOL_MAX` unset, 20 users for 5 hours. It answered 70,188 turns
(234 a minute, p95 171 ms) with no errors, declines, 429s or 5xx. Memory was sampled once a minute:

- web held flat: 656 MiB after the first hour, 655 MiB over the last ten minutes.
- db went from 78 to 163 MiB, and 140 MiB of the end figure is shared memory: Postgres's 128 MiB buffer
  pool, which was full at the end. Process memory stayed at 7 MiB. Over the last 100 minutes db grew 1.5%.
- the database grew from 50 MB after the first hour to 186 MB at the end, about 2.4 KB per turn over
  those four hours.

No leak showed in 5 hours. Run 46102086636, image `0.3.0-preview.1`.

## Database size

From production, read as aggregates only, on 2026-11-06:

- A stored conversation takes about 11.1 KB on disk with its indexes (19 MB across 1,823
  conversations). The p90 conversation's document is about twice the average.
- A signed-in account keeps about 8.5 conversations.
- So 1,000 active accounts need about 95 MB for conversations, or about 185 MB if every conversation
  were p90-sized. Rate-limit events, settings and accounts add a few MB more.

A 1 GB Postgres volume holds roughly 10,000 active accounts at today's usage, before uploads, which are
stored outside the database.

## Connections

On Vercel each function instance holds up to `PG_POOL_MAX` connections: 25 on Current AI's deployments,
or 1 when it is unset. The run peaked at 29, through Neon's pooler. The pooler takes 10,000 client
connections and keeps up to 90% of `max_connections` open to Postgres; the PR's branch allowed 901,
which is about 810.

The compose stack (`deploy/compose.yaml`) runs one long-lived Node process, so the default of 1 sends
every request's queries down one connection. Set `PG_POOL_MAX` to 10 or so there. Stock Postgres allows
100 connections.

## Limits that bound one account

These hold any single account to a share of the deployment's capacity:

- 20 turns a minute per session, plus a per-IP ceiling
- 200 chat turns a day per account, 2,000 for a team account. Production's busiest account-day over 60
  days was 55 turns.

  Every limit, with its env override if it has one, is in `web/config/usageLimits.ts`.
- a service-wide daily request cap, `GLOBAL_DAILY_REQUEST_CAP`

## What this does not cover

- Inference. A real model adds its own time to first token and its own concurrency limit, and on a
  real deployment that is usually the first limit reached.
- Slow streams. The real-length answers stream in about 3 s, against production's mean of 10 s. A slower
  model holds each connection open longer at the same work per turn, so more streams are open at once at
  the same turns a minute; the climbs did not measure that cost.
