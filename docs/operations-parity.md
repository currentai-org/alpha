# Operations parity: the private monorepo's workflows

Alpha's code lives here, but some of the checks that watch the hosted site, alpha.aipotluck.org, still run as
workflows in the private repository Alpha moved out of. That repository will delete its copy of the chat code,
and a workflow still there then stops running, or keeps testing a frozen copy. This page lists each workflow
there that mentions chat, Alpha or the agent service, with what happens to it.

- **port**: it watches or tests Alpha, and nothing here does the same yet.
- **split**: some of its jobs port and the rest stay.
- **in-alpha**: a workflow here already does it; the twin column names it.
- **keep**: it serves the website, the CMS, the gap map or the maintainers' own tooling, and mentions chat only
  in passing.

Ports go in this order: production watchers, then end-to-end suites, then config and flag checks, data jobs and
evals. Each group is its own batch of work. The verdicts come from reading each workflow and the scripts it runs.

Counts: port 39, split 6, in-alpha 11, keep 19.

| Workflow | Verdict | Group | Twin here | What it hits | Why |
|---|---|---|---|---|---|
| `agent-service-alert` | port | watcher |  | agent-service healthz+Axiom | Axiom and healthz alerts for the agent service; alpha has none. In progress, alpha PR 86. |
| `agent-service-e2b-contract` | port | watcher | agent-service-deploy.yml:contract (push only, no nightly) | E2B develop host | Nightly E2B contract run; alpha runs it only on deploy. In progress, alpha PR 86. |
| `alpha-demo-probe` | port | watcher |  | alpha.aipotluck.org | Daily demo-task content-trap run against production Alpha; alpha repo has no such probe. |
| `axiom-alert` | port | watcher |  | Axiom aipotluck-eu | Threshold queries on chat logs four times hourly; alpha already carries axiom-alert.mjs but no workflow. |
| `chat-trajectory-probe` | port | watcher |  | alpha.aipotluck.org | Daily six-turn conversation against production Alpha; no alpha equivalent. |
| `empty-turn-rate` | port | watcher |  | Axiom aipotluck-eu | Daily share of chat turns with no answer text, from Axiom logs; no alpha equivalent. |
| `live-vendor-tests` | port | watcher |  | HF router, judge, Coop, urlGuard | Nightly live vendor contract specs for chat providers and safety vendors; no alpha equivalent. |
| `model-shape-probe` | port | watcher |  | model router, Mistral hosts | Weekly request-shape probe over the router's Mistral hosts; chat model config. |
| `prod-config` | port | watcher |  | alpha.aipotluck.org | Hourly check that served config matches expectations file; alpha has verify-prod-config.mjs but no workflow. |
| `release-soak` | port | watcher |  | Axiom aipotluck-eu | Scores production deploy against real chat turns; started by www deploy smoke, so alpha releases get no soak. |
| `secret-scan-routes` | port | watcher |  | alpha.aipotluck.org | Scans public API responses for credentials after deploy; scans alpha only. |
| `served-backends` | port | watcher |  | prod chat DB | Daily check that served-backend measurement still arrives, reading production chat DB. |
| `signin-probe` | port | watcher |  | alpha.aipotluck.org | Real sign-in round trip every 30 min. Blocked: needs production DATABASE_URL to read the OTP; a public repo holding it is the owner's call. |
| `staffing-drift-gate` | port | watcher |  | alpha.aipotluck.org | Daily staffing-arithmetic fixture against production Alpha; chat answer quality. |
| `journey-gallery-nightly` | port | e2e |  | develop deployment | Nightly dispatch of the chat journey gallery on develop; chat QA. |
| `open-webui-import` | port | e2e |  | none | Alpha's Open WebUI export imported into real Open WebUI 0.12.0; alpha has the spec but no workflow. |
| `persona-dogfood` | port | e2e |  | develop.aipotluck.org | Signed-in adversarial personas on develop, filed as tickets; chat QA. |
| `sign-in-local` | port | e2e |  | none | Local mock-OIDC sign-in walk; mock-oidc and scripts absent from alpha. |
| `storage-local` | port | e2e |  | none | Custodial file storage scenario on local disk and S3; alpha lacks the scenario run. |
| `thunderbolt-import` | port | e2e |  | none | Alpha export through Thunderbolt's own importer, weekly at its main; alpha has export spec only. |
| `walkthrough` | port | e2e |  | develop.aipotluck.org | Films chat walkthrough tours on develop into mp4; tours are chat journeys. |
| `flag-class-audit` | port | config |  | PostHog | Reports chat fix-flags dark in production, reading the chat flag registry against PostHog. |
| `flag-registry` | port | config |  | PostHog | Reconciles chat flag registry keys a PR adds against PostHog; alpha bakes flags but has no check. |
| `catalog-entities-sync` | port | data |  | gap-map DB | Rebuilds chat citation catalog-entities.json from the gap-map database and opens a PR; output lives in chat code. |
| `develop-cleanup` | port | data |  | develop host /chat/api/cleanup | Daily TTL sweep of develop chat DB through chat's cleanup endpoint; needs alpha-develop target. |
| `rag-corpus-export` | port | data |  | chat DBs | Exports each environment's chat RAG corpus daily and opens a PR; chat database content. |
| `storage-backup-ci` | port | data |  | S3 stores | Tests storage-backup/ (custodial file backup); alpha has no storage-backup directory. Confirm it ports. |
| `sync-cip-scores` | port | data |  | CIP score source | Stages CIP benchmark scores into a chat data file; inert until source URL set. |
| `embedder-compare` | port | eval |  | HF model download | Times self-host embedder and reranker candidates on CI runners; script and workflow absent from alpha. |
| `evaluation-answer-refresh` | port | eval |  | develop and prod chat DB | Regenerates eval answers and imports them into chat databases; uses chat catalog. |
| `language-probe` | port | eval |  | develop.aipotluck.org | Daily reply-language probe across 20 languages on Apertus; chat behaviour. |
| `personal-instructions-probe` | port | eval |  | develop.aipotluck.org | Weekly personal-instructions Inspect task over every picker model; chat behaviour. |
| `route-probe-check` | port | eval |  | agent-service deployment | Nightly agentic-vs-direct router probe against deployed agent service. In progress, alpha PR 86. |
| `agent-service-release` | port | other |  | GHCR image | Builds ghcr agent-service image on agent-service-v* tags for the infra chart; alpha builds none. In progress, alpha PR 86. |
| `async-audit` | port | other |  | none | Lints chat server async code (audit:async); script exists in alpha but no workflow runs it. |
| `db-compare` | port | other |  | none | Ten identical chats on Open WebUI, LibreChat and Alpha, then store dump; alpha has selfhost/db-compare but no workflow. |
| `mutation-pr` | port | other |  | none | Stryker on changed chat candidates per PR; candidates are chat files only. |
| `pr-preview-env` | port | other |  | Neon, Vercel previews | Per-PR Neon branch and Vercel preview for scenario suite; site-only www needs no database. Confirm. |
| `promotion-timing` | port | other |  | Axiom turn timings | Scores develop chat per-stage turn timings before promotion; chat data. Gate shape may not suit alpha. |
| `scenario-suite-live` | split | watcher |  | alpha.aipotluck.org, develop.aipotluck.org, www.aipotluck.org | alpha production and develop legs port; the production-www leg (@www specs) stays. |
| `journey-gallery` | split | e2e |  | develop deployment | public-claims job (site pages) stays; deployment, suite shards, sign-in-local, language-probe, critique, publish are chat QA and port. |
| `scenario-suite-check` | split | e2e |  | Vercel PR previews | Chat scenarios and visual baselines port; site scenarios, merge-queue wake and quarantine stay. Alpha e2e covers mock model only. |
| `outside-state` | split | config |  | Doppler, PostHog, npm | env-drift, env-drift-preview, flag-registry, flag-intent check chat config and port; deps-live (npm advisories) stays. |
| `mutation-nightly` | split | other |  | none | stryker-web and mutmut route_probe_scoring port; hook-adversarial-table (maintainer hooks) stays. Manual dispatch only. |
| `python-pr` | split | other |  | none | Inspect task tests under web/evals port; ruff and pyright on notebooks and scripts stay. |
| `agent-service-ci` | in-alpha |  | ci.yml:agent-service tests |  | Lint, types and tests for agent-service already run in alpha's CI. |
| `agent-service-deploy` | in-alpha |  | agent-service-deploy.yml:deploy |  | Alpha's copy is dispatch-only until this one is deleted; its push trigger arrives then. |
| `migration-compat` | in-alpha |  | migrations.yml:rollback-safe | none | Base sign-in walk against head schema; alpha's rollback-safe migration check is the twin. |
| `mock-model-e2e` | in-alpha |  | e2e.yml:mock-model | none | Mock-model scenario suite; the workflow itself says it mirrors alpha's e2e.yml. |
| `prod-alias-watchdog` | in-alpha |  | release-drift.yml (alpha PR 88, in flight) | www, alpha.aipotluck.org | www job stays in monorepo; alpha-release job ports as release-drift.yml. |
| `selfhost-load` | in-alpha |  | load.yml:load | none | Compose stack at 20 and 60 users plus soak; same jobs exist in alpha's load.yml. |
| `selfhost-smoke` | in-alpha |  | selfhost.yml:smoke | none | Self-host stack boot and turn; alpha has safety-profile, gpu, s3, env-drift twins. google-profile, hosted, hosted-hf lack twins. |
| `selfhost-two-process` | in-alpha |  | load.yml:two-web | none | Two web processes on one stack; alpha's two-web job is the nearest twin. Confirm it checks flag snapshots. |
| `synthetic-turn` | in-alpha |  | synthetic-turn.yml (alpha PR 88, in flight) | alpha.aipotluck.org, alpha-develop.aipotluck.org | Real chat turn on prod every 30 min and develop hourly; ported by alpha PR 88. |
| `web-image` | in-alpha |  | image.yml:smoke | none | Builds image and runs guest turn; the published image is built from alpha anyway. |
| `web-load-run` | in-alpha |  | load.yml:load | none | k6 against PR preview; alpha loads the compose stack instead, not a Vercel preview. |
| `alpha-freeze` | keep |  |  | none | Monorepo-only guard refusing edits to moved paths; stops mattering once chat code is deleted. |
| `calque-weekly` | keep |  |  | none | Weekly calque scan of web/ filing tickets; ticket tooling, chat only incidental. |
| `ci` | keep |  |  | none | Monorepo CI for site, CMS and tools; chat tests vanish with deletion. Alpha's ci.yml covers chat. |
| `dependabot-alert-filer` | keep |  |  | none | Files Linear tickets for Dependabot alerts; maintainer ticket tooling. |
| `dependabot-stuck` | keep |  |  | none | Alerts when dependency PRs pile up in the monorepo; tooling. |
| `instance-deploy` | keep |  |  | event instance hosts | Deploys event instances from web/ on main; instance config is monorepo-only. Needs a decision once chat code goes. |
| `linear-release` | keep |  |  | none | Marks Linear issues Done on promotion to main; maintainer tooling. |
| `merged-past-red` | keep |  |  | none | Warns on develop PRs merged past red checks; monorepo process tooling. |
| `post-deploy-smoke` | keep |  | deploy.yml:production smoke (chat leg) | www.aipotluck.org | Smokes www after deploy; chat leg skipped on site-only, so alpha's deploy smoke owns chat. |
| `promotion-fixes` | keep |  |  | none | Checks Fixes lines in promotion PRs against Linear; ticket tooling. |
| `roadmap` | keep |  |  | none | Builds and audits the roadmap data; site. |
| `scenario-quarantine-proposals` | keep |  |  | none | Files Linear digest of flaky scenario tests from the ledger; ticket tooling. |
| `scheduled-workflow-drift` | keep |  |  | none | Checks scheduled workflows on main are live; alpha needs its own copy once watchers land. |
| `sdlc-gate-coverage` | keep |  |  | none | Checks gates.json covers every monorepo workflow; tooling. |
| `site-only-smoke` | keep |  |  | none | Site-only www build serves site and 308s chat to alpha; site. |
| `spot-rerun` | keep |  |  | none | Reruns jobs lost to spot interruption on monorepo runners; CI plumbing. |
| `ticket-promotion-check` | keep |  |  | none | Linear state against PR ancestry; ticket tooling. |
| `trig-sweep` | keep |  |  | PostHog, Linear | Writes PostHog flag reports onto Linear tickets; ticket tooling. |
| `verify-closer` | keep |  |  | none | Closes Verify tickets from facts; maintainer tooling. |

## What alpha.aipotluck.org depends on outside both repositories

| Service | What it holds or does | Features that need it |
|---|---|---|
| Doppler, project `alpha-chat` | `prd_alpha` and `preview_alpha` hold the hosted site's and alpha-develop's runtime config and sync to the Vercel project. `ci-prd` is a narrow read config for the watchers (log-query token, analytics keys). | Every feature on the hosted site |
| Neon | The chat database, its per-PR branches and pre-deploy snapshots | Sign-in, conversations, sharing, the RAG corpus, cleanup |
| Hugging Face buckets | Per-user file storage | My files, attachments |
| Hugging Face router, Mistral | Model serving | Chat, the S1 input screen's judge |
| Firecrawl | Web search and page reads | Search with sources |
| Resend | Email sign-in codes and mail | Sign-in, mail |
| E2B on AWS hosts | Sandboxes for agent mode | Agent mode |
| Coop | The child-safety verdict, which fails closed | The hosted edition's safety screen |
| PostHog (EU) | Feature flags, `latency_ms` and `ttft_ms` per turn | Flagged features (agent mode access, reply language), analytics |
| Axiom | The retained production logs (`aipotluck-eu`, `agent-service`) | The alert, empty-turn-rate and release-soak watchers |
| Better Stack | The status page and the synthetic turn's heartbeat | Uptime reporting |
| Slack | Alert webhooks | Every watcher's alert |
| Vercel | Hosting for alpha.aipotluck.org and alpha-develop | The hosted site |

No workflow reads a Payload CMS page for Alpha.

## Which features work only on a hosted service

Each feature in `deploy/features.json` has at least one placement that runs on a self-hosted machine or on a
server you run, so no feature needs the hosted site's vendors. Two of the hosted edition's safety checks have
no self-hosted placement yet: the S1 input screen and the Coop child-safety verdict. A self-host screens turns
with Shieldstral or with an endpoint of its own, or runs unscreened and says so.
