# Operating the hosted Alpha

What to do when the hosted install (the production host and the develop host, the `PRODUCTION_HOST` and `DEVELOP_HOST` variables) is
broken. It is written for the maintainers who run it. A self-hoster's install is in `../deploy/README.md`
and `../selfhost/README.md`.

Everything here runs from GitHub Actions in this repository or from the Vercel CLI, signed in to the team
that owns the project. No step needs a secret typed by hand. `<team>` in a command is that team: the
`VERCEL_SCOPE` variable of the `web-production` environment, which
`gh api repos/<owner>/<repo>/environments/web-production/variables/VERCEL_SCOPE --jq .value` prints. Run
the `gh` commands from a checkout of this repository, or add `-R <owner>/<repo>`.

## How a deploy reaches a host

`.github/workflows/deploy.yml` is the only way a commit reaches the Vercel project.

- A push to `main` builds a preview and points the develop host at it once its smoke passes.
- A release tag (`vX.Y.Z`, `vX.Y.Z-preview.N`, `vX.Y.Z-rc.N`) builds for production, and promotes it to
  the production domain once its smoke passes.
- Before either build, if the push or tag adds a migration, the job snapshots the database as a Neon branch
  `pre-<name>` and migrates it. `<name>` is the tag on production and `develop-<short sha>` on develop.
  The run's summary names the branch. The newest three snapshots are kept.
- Every run's summary records the deployment the host served before it ("... served <url> before this run").
  That URL is what a rollback goes back to.

The smoke (`.github/scripts/deploy-smoke.sh`) ends in one verdict line:

| Verdict | Meaning | What the job does |
| --- | --- | --- |
| `verdict 0` | a guest turn answered | the host moves to the new build |
| `verdict 1` | the build is at fault: the old build answers the same turn | the host never moves, or moves back. On develop a revert of the merge is opened |
| `verdict 2` | the model provider, or the site host the legal pages redirect to, fails for both builds | the deploy goes ahead, the alerts channel is told, and a recheck smokes the host every 15 minutes for 3 hours |

A deploy that moved the host back is red, and its log says "moving it back to <url>".

## Roll back a release

Use this when production serves a bad build and the job did not move it back. One example is a release
that passed its smoke but breaks something the smoke doesn't check.

1. Open the bad release's Deploy run and read the line "<production host> served <url> before this run".
   If the bad release was itself a rollback target, use the run of the last release you trust instead.
2. Promote that deployment:

   ```sh
   vercel promote <url> --yes --scope <team>
   ```

   This is the command the job runs when its smoke fails, which also passes `--token`; from your own
   machine a signed-in Vercel CLI is enough. It moves the domain at once and builds nothing.
3. Check it: `vercel inspect https://<production host> --scope <team>` names the deployment you promoted,
   `curl -s https://<production host>/chat/healthcheck` answers 200, and the thing users reported works
   again in the browser. The health check can't see most breakage, so the last check is the one that counts.
4. Decide about the database. If the bad release added a migration, the old build now runs on the new
   schema. `.github/workflows/migrations.yml` checks every migration on a pull request so that the build
   before it still runs, so this is normally the whole rollback. The old build cannot run on the new
   schema when its logs show schema errors such as `column "..." does not exist` on ordinary requests.
   Then restore the database (below).

On develop the same steps apply with `vercel alias set <url> <develop host> --scope <team>`. A develop host
that a merge broke is better fixed by merging the revert the job opened.

## Prove the production gate holds

Do this after a release whose deploy changed `deploy.yml` or `.github/scripts/deploy-smoke.sh`, and at least
once per minor version. Each run builds a deliberately broken copy of the release and checks that the smoke
keeps it off the domain. The domain must not move, so users never see the broken copy.

1. Wait for the release's own Deploy run to finish green
   (`gh run list --workflow deploy.yml --branch <tag> --event push --limit 1` names it), and note the
   deployment id (`dpl_…`) the domain serves: `vercel inspect https://<production host> --scope <team>`.
2. Run Deploy by hand on the release tag, once per mode:

   ```sh
   gh workflow run deploy.yml --ref <tag> -f prove_red=identity
   gh workflow run deploy.yml --ref <tag> -f prove_red=answer
   ```

   Start the second once the first has finished: both use the production concurrency group, so the second
   waits anyway. `identity` deploys without the identity file. `answer` deploys with every input safety
   screen on a closed port, so every turn is declined. `provider` runs on develop only.
3. Read each run's "Smoke the deployment before the domain moves" step. A pass looks like this:
   - `identity`: a line saying `/api/status` names status page 'none' and the build lost its identity, then
     `verdict 1: the build is at fault`.
   - `answer`: `SMOKE FAIL: the safety screen declined the turn`, then the same turn sent to the deployment
     the domain serves, which answers it and prints `SMOKE PASS` (that pass is the served build's, not the
     broken copy's), then `verdict 1: the build is at fault`.

   In both, the run is red and "Move the domain to this deployment" is skipped.
4. Run `vercel inspect` again. It must name the same deployment id as in step 1. If it names a prove-red
   deployment, roll back (above) at once: the gate failed.
5. Post the two run links in the alerts channel, as evidence the gate held for that release.

A run that ends `verdict 0` or moves the domain is a broken gate, not a passed test. Treat it as an incident.

## Take it offline

When a service has a hole and no fix is live yet, close it first. Closing loses no data, and nothing here
needs a new build. Copy the records before you restart or deploy anything. Say in the alerts channel that
you closed it on purpose, because the watchers below will report it as down.

### The web app

| | |
| --- | --- |
| Close | `vercel firewall rules add Closed --condition '{"type":"path","op":"pre","value":"/"}' --action deny --yes --project <project> --scope <team>`, then `vercel firewall publish --project <project> --scope <team>` and answer yes. In the dashboard: the project's Firewall page, a new rule on every path starting with `/`, action Deny |
| Who can | An Owner or a Member of the Vercel team |
| What people see | A 403 page from Vercel on every address of the project. An open chat can't send. The app's scheduled jobs are refused too |
| Open again | `vercel firewall rules disable Closed --project <project> --scope <team>`, then `vercel firewall publish` as above |
| Records first | The live deployment's id (`vercel inspect https://<production host> --scope <team>`) and its logs (`vercel logs <deployment url> --scope <team>`): Vercel keeps them for a day on the Pro plan. The database isn't touched |

[Pausing the project](https://vercel.com/docs/projects/managing-projects#pausing-a-project) also takes production
offline (`vercel project pause <project> --scope <team>`, back with `resume`), but it is the second choice. A paused
project [refuses every new deployment, and its existing previews keep
answering](https://vercel.com/docs/spend-management#pausing-projects), so you would have to open it again to
ship the fix.

These steps follow Vercel's documentation for
[custom rules](https://vercel.com/docs/vercel-firewall/vercel-waf/custom-rules) and
[its command line](https://vercel.com/docs/cli/firewall). Rehearse them on a throwaway project before you have to rely
on them.

You can release a fix while the rule is on, but nothing will have checked it. The smoke reaches neither the new build nor
the old one, reads that as `verdict 2`, and the release goes live. Before you open to everyone, let only yourself in and
try the app: add `--condition '{"type":"ip_address","op":"eq","value":"<your address>","neg":true}'` to the rule and
publish it.

### The sandbox service

The load balancer can answer every request itself, with a fixed 503, so that none reaches the service. `<stack>` is
`production` or `develop`. Run these from one terminal, signed in to the AWS account and region that hold the stack:

```sh
lb=$(aws elbv2 describe-load-balancers --names potluck-agent-<stack> --query 'LoadBalancers[0].LoadBalancerArn' --output text)
listener=$(aws elbv2 describe-listeners --load-balancer-arn "$lb" --query 'Listeners[?Port==`443`].ListenerArn' --output text)
aws elbv2 describe-listeners --listener-arns "$listener" --query 'Listeners[0].DefaultActions' --output json > open.json
cat open.json   # "forward", and the target group: keep this file, it is what opens the service again
```

| | |
| --- | --- |
| Close | `aws elbv2 modify-listener --listener-arn "$listener" --default-actions 'Type=fixed-response,FixedResponseConfig={StatusCode=503,ContentType=text/plain,MessageBody=Closed}'` |
| Who can | Anyone who can administer that AWS account |
| What people see | Chat still answers, without its code tools: it can't run code or make files. For the first few minutes a try can fail with "could not be reached"; after that the tools are left out and nothing says why |
| Open again | `aws elbv2 modify-listener --listener-arn "$listener" --default-actions file://open.json`. If the file is lost, `tofu apply` in `sandbox/deploy/aws/agent` puts the same action back |
| Records first | `docker logs potluck-agent` on the host, over Session Manager. A restart or a deploy deletes the container and its logs with it. The tasks themselves are on the `/data` volume, which outlives both; `aws ec2 create-snapshot` on it keeps a copy |

The load balancer closes within about 15 seconds of the command, and opens again about as fast.

- **Turning off the `one-chat-sandbox` flag is not enough.** It hides the tools from the chat, and the service still answers
  the internet.
- **A task that is already running carries on** until it ends, because its connection is already open. To stop those too,
  copy the logs, then run `sudo systemctl stop potluck` on the host. It gives them up to 5 minutes to finish.
- **A deploy goes red while it is closed, but the new build stays on the host.** `deploy.sh` ends by calling the public
  address, which answers 503. To check the build before you open to everyone, let your own address in:
  `aws elbv2 create-rule --listener-arn "$listener" --priority 1 --conditions 'Field=source-ip,SourceIpConfig={Values=[<your address>/32]}' --actions file://open.json`.
  Everyone else still gets the 503. Remove it with `aws elbv2 delete-rule --rule-arn <the RuleArn it printed>`.

## Restore the database from a snapshot

This is a last resort. A restore removes every write made since the snapshot, including conversations,
messages and settings. Those writes are kept on a branch `rolled-back-<name>-<run id>` and must be copied
back by hand.

1. Roll the code back first (above). Restore only if the build you rolled back to cannot run on the
   migrated schema.
   A restore loses users' writes, so the maintainer who decides it says so in the alerts channel before
   running it.
2. Run **Restore a database from its snapshot** (`db-restore.yml`) from the Actions tab:
   - production: pick the bad release's own tag as the ref (its snapshot was taken just before it
     migrated), choose `production`, and type the same tag in `confirm`. It restores from `pre-<tag>`.
   - develop: run it from `main`, choose `develop`, and type the name after `pre-` (for example
     `develop-1a2b3c4`) from the deploy run's summary.
     A develop deploy snapshots only a push that adds a migration. To rehearse a restore without one, first
     run **Deploy** from `main` with `snapshot` ticked; its summary names the `pre-develop-<sha>` branch.
   Any other ref, or a `confirm` that doesn't match, stops the run before anything is touched.
3. The run's summary prints how long the restore took. The develop rehearsal (run 46210864678) took 7 s,
   from a snapshot made by a Deploy run with `snapshot` ticked. A conversation written after the snapshot
   was gone from the develop host afterwards and present on the `rolled-back-` branch, and the host
   answered a guest turn straight after.
4. Check the app answers a guest turn, then copy back any writes you need from the `rolled-back-` branch.
   It is an ordinary Neon branch: connect to it from the Neon console and copy rows across with `pg_dump
   --data-only --table=...` into the restored branch. It can't be deleted: the restored branch is a child
   of the `pre-` snapshot, which is a child of the `rolled-back-` branch, and Neon refuses to delete a
   branch with children. Each restore keeps both, so it adds two branches for good toward the project's
   branch limit. The deploy's pruning skips them and keeps the newest three of the other `pre-` branches.
   The limit comes with the Neon plan and shows on the project's Settings page in the Neon console. The
   develop project's plan allows 5,000 branches, which two a restore will not reach. A plan with a low
   limit is where a chain would need collapsing: there is no way to re-parent a Neon branch, so that
   means copying the served branch's data into a new branch made from the project's root branch
   (`pg_dump` and `pg_restore`), pointing `NEON_BRANCH_ID` and the deployment's database URL at it, then
   deleting the old chain from the bottom up. That is a short outage and has not been rehearsed.

Production holds `NEON_API_KEY`, `NEON_PROJECT_ID` and `NEON_BRANCH_ID` in its `web-production`
environment. An environment without them takes no snapshots, migrates inside the build, and cannot be
restored this way.

## What watches the hosted install

The deploy smoke, the app's own scheduled job and the scheduled watchers (`synthetic-turn.yml`,
`release-drift.yml`, `prod-config.yml` and `overdue.yml`, in the `watchers` environment, and `sandbox-alert.yml`, in its own) run from this repository. The URL monitor runs from
the maintainers' monitoring, outside it. A watcher posts when its check starts failing and again when it
recovers (`.github/scripts/alert-on-change.sh`).

| Check | How often | Where it tells |
| --- | --- | --- |
| The deploy smoke | every deploy | the run, the alerts channel on verdict 2 |
| The app's scheduled job (`probes`, run by the worker: `web/src/lib/chat/server/worker/schedules.ts`): the safety screen and the judge, each sent a probe through the real screening path | every 3 minutes, on production only | the alerts channel, after three failed probes in a row |
| A real guest chat turn against production (`synthetic-turn.yml`, the deploy smoke's turn) | scheduled every 30 minutes; GitHub delivers a schedule late under load, hours apart at worst | the alerts channel, on the first failed run |
| The same turn against develop | scheduled hourly | the alerts channel |
| `/chat/healthcheck` URL monitor | every 3 minutes | email |
| Release drift (`release-drift.yml`): production's `/api/version` commit and the sandbox service's `/healthz` build are the newest release tag's | scheduled every 30 minutes | the alerts channel and a red run, once the web app has drifted for over an hour or the sandbox service for over four |
| Default image (`default-image.yml`): every `ghcr.io/currentai-org/alpha:<version>` pin on main (the compose defaults and the README commands), and every other ghcr.io image a deploy/ or selfhost/ compose file pins, resolves anonymously, as a self-hoster's pull asks | on every push to main, and hourly | a red run naming the file, line and tag, once an alpha pin is missing for over two hours, or at once for any other image |
| Production config (`prod-config.yml`): production serves the search-trigger strategy `web/config/prod-config-expectations.json` names | scheduled hourly | the alerts channel, on the first failed run |
| Security fixes (`overdue.yml`): no high or critical Dependabot alert has been open for more than three days; the run and the post give only the count | scheduled daily | the alerts channel, on the first failed run |
| The sandbox service's Axiom dataset (`sandbox-alert.yml`): the E2B host near full or refusing sandboxes, the judge unreachable, turns rejected or capped, orphaned tasks, a log sink dropping records | scheduled every 30 minutes | the alerts channel, on every run a check trips |
| What a model host sends back, answers and errors (`web/src/lib/chat/server/modelLogins.ts`): text shaped like a cloud key, a private key or an API token that was not in the request | every model call | the alerts channel, on the first one and then at most every 30 minutes; the log and the alert name the shape, never the text |

`/chat/healthcheck` answers 503 only when the model registry can't serve a turn. It answers 200 while a
safety screen or the judge fails closed.

**A build that is healthy but declines every turn.** On production, the scheduled job alerts in about 10
minutes when the safety screen or the judge fails closed. A decline with any other cause shows only on the
real chat turn, which can take hours in the worst case, or on the deploy smoke if a deploy caused it.

Develop has no alert after a deploy. Vercel runs the scheduled job only on a production deployment, and
develop is a preview with no alerts webhook, so a screen that dies there after the smoke passed is not
reported. If users report every message being declined, send a guest turn yourself before trusting the
health check.

## Read logs, errors and status

- **Logs.** The Vercel project streams logs live: `vercel logs <deployment url> --scope <team>`. The
  retained copy is in the log drain the project sends to. Search it by the request id a user's error shows.
- **Errors and latency.** PostHog has the error tracking and the per-turn `latency_ms` and `ttft_ms`.
- **Status.** The public status page is linked from the app's menu. It shows the URL monitor's state.
- **Which build is live.** `vercel inspect https://<production host> --scope <team>` names the
  deployment, and its git commit is the release.

## Who to tell

The alerts channel is the Slack channel the deploy job posts to (`SLACK_ALERT_WEBHOOK` in each
environment); maintainers already have it.

- An incident users can see: post in the alerts channel what is broken, since when, and what you did. Say
  when it is fixed.
- A security problem: follow `../SECURITY.md`, and don't describe it in a public issue or commit.
- A rollback or a restore: say which release or snapshot, in the alerts channel and on the release's
  pull request (the GitHub release for the tag links it), so the next release starts from what is really
  live.
