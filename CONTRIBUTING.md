# Contributing

Contributions are welcome as issues, discussion and pull requests.

## Where Alpha is developed

Here. This repository is the only home of Alpha's code: the maintainers' own changes open as pull
requests against `main`, the same as yours. For a large change, open an issue first so the approach can be
agreed before you build it.

## Branches and releases

The model is trunk-based:

- Branch off `main`, keep the branch short-lived, and open a pull request. The merge queue merges it
  once its checks pass. There is no long-lived `develop` or `release` branch. A maintenance branch
  `release/vX.Y` appears only when an older line needs a patch.
- A pull request's title is a conventional commit (`fix: …`, `feat(chat): …`, `!` before the colon for
  a breaking change), because it becomes the squash commit that the changelog is built from.
- A release is a semver tag, `v0.x.y`; there are no date tags. release-please keeps a release pull
  request open on `main` with the next version and `CHANGELOG.md`. Before merging it, add any database
  migration or breaking configuration change to its notes. Merging it tags `main`, and that cuts the
  release.
- Until `v0.3.0`, releases are previews: each one is the next `v0.3.0-preview.N`, deployed and imaged
  like any release. At the feature freeze, set `prerelease-type` in `release-please-config.json` to
  `rc` and merge a commit whose message ends in a `Release-As: 0.3.0-rc.1` line. To cut `v0.3.0`
  itself, end one in `Release-As: 0.3.0`, then set `versioning` back to `default` and `prerelease` to
  `false`.
- Each tag gets one container image on GHCR, signed with cosign, with an SBOM and a provenance
  attestation. The `main` tag is the edge build. A tag's GitHub release stays a draft until that image is
  tagged and signed (`.github/workflows/image.yml`), so a release whose image fails is never published.
- The hosted instance deploys the way a self-hoster would: every merge to `main` deploys to its develop
  host, and a release tag deploys production (`.github/workflows/deploy.yml`).
- That deploy does not release the hosted worker. After a release tag deploys production, release it
  by hand with `STACK=worker deploy/aws/stack.sh release` (`deploy/aws/README.md`). Drop this step
  once the worker is deployed with the rest of the release.
- If you run Alpha yourself, pin a tag or a digest, not `main`.

## How a pull request is reviewed and merged

- **Checks.** CI runs on every pull request. For a pull request from someone outside the repository's
  collaborators, GitHub holds the workflows until a maintainer approves running them.
- **Code review.** A model reviews the pull request when it opens, reopens or leaves draft, and when the
  `review` label is added; while the label is on, every push is reviewed again (`code-review.yml`). Its
  findings arrive as one comment, and its verdict is a check on the head it read. A pull request from a
  fork gets no model review, because the review key is a repository secret, so a maintainer reads it and
  approves the head instead.
- **Merging.** `main` takes squash merges only, through GitHub's merge queue. A maintainer adds a pull
  request to the queue, and it merges once every required check passes on the queued commit. The rules on
  `main` list no one who may bypass them, maintainers included.
- **Maintainers** are the `@currentai-org/current-ai` team (`.github/CODEOWNERS`). `GOVERNANCE.md` says
  who decides what.
- No contributor licence agreement or sign-off line is asked for.

## How this project uses AI

Coding agents write much of Alpha's code, under the same rules as anyone else's change: a pull request, the
model review above, every required check, and the merge bar below.

If you use an AI tool for a pull request, you answer for it as if you wrote it by hand. Run the change
before you open the pull request, and say in it how you checked it.

## The merge bar

A change counts as done when it clears three checks, two of them after the merge:

1. Before the merge, every required check on the pull request is green. One of them is the scenario
   suite against a mock model (`e2e.yml`'s `mock-model` job, `web/scripts/mock-model-e2e.sh`), which runs
   the app, Postgres and a mock model on the runner and reads no secret, so a fork's pull request runs it
   too.
2. After the merge, `deploy.yml` deploys `main` to the develop host and sends it one real guest chat turn.
   A build that fails it never takes the host, or the host moves back and a revert of the merge opens.
3. Then the evidence: one scenario spec that drives the change, run against the develop host with its
   real model, passing, and its result read. Link the run, or paste its last lines, in the pull request.

```sh
cd web
SCENARIO_BASE_URL=https://<develop host> SCENARIO_DATABASE_URL=<its database URL> SCENARIO_CHAT_SURFACE=1 \
  pnpm test:e2e:scenarios e2e/scenarios/<file>.spec.ts
```

The sign-in helper reads its one-time code from that database, so this run needs a maintainer's
credentials.

A change with nothing a spec can drive (a workflow, a document) says so in its pull request instead.

## Report an issue

Open a GitHub issue for bugs, unclear code, or a hosted service you couldn't replace. Include the file
path and line number where possible. Report a vulnerability as `SECURITY.md` describes, not in an issue.

## Run the checks

CI runs these on every pull request and every push to `main`:

```sh
pnpm install --frozen-lockfile
cd web
pnpm lint && pnpm selfhost:flag-table
node scripts/gen-env-ci.mjs && cp .env.ci .env && pnpm check
pnpm i18n:compile && pnpm test:ci:fast
pnpm build
```

### Leak checks, and a hook that runs one before you commit

Three CI jobs look for text that shouldn't be public. `leak check (gitleaks)` scans every commit a
change adds for keys and tokens. `leak check (forbidden text)` checks the lines it adds against a
private list of names, internal hosts and paths. `leak check (PR and commit text)` runs that same list
over the pull request's title, body and commit messages, and runs again in the merge queue, so it also
reads a body edited after the checks first ran. Write roles instead of people's names, and leave out
local paths and internal hostnames. The private list exists only in CI, so a fork's pull request gets
those two checks in the merge queue.

To have gitleaks refuse a secret before it reaches a commit, install
[gitleaks](https://github.com/gitleaks/gitleaks) and turn on the repository's hooks once per clone:

```sh
git config core.hooksPath .githooks
```

`pre-commit` scans what you staged and `commit-msg` scans the message, with the config CI uses. Without
gitleaks installed, each prints one line and lets the commit through. If you had your own `commit-msg`
hook, move it to `.git/hooks/commit-msg.local` and it still runs.

### Run the whole pull request gate with act

[act](https://github.com/nektos/act) runs `.github/workflows/ci.yml` itself in Docker, so a local pass
covers the same jobs as the pull request gate. From your branch, with `upstream` pointing at this
repository:

```sh
git fetch upstream main
printf '{"pull_request":{"base":{"sha":"%s"},"head":{"sha":"%s"}}}' \
  "$(git merge-base HEAD upstream/main)" "$(git rev-parse HEAD)" > /tmp/act-event.json
act pull_request -W .github/workflows/ci.yml -e /tmp/act-event.json --privileged \
  -P ubuntu-latest=catthehacker/ubuntu:act-latest
```

The event file gives the two leak checks the commit to diff against; without it they fail at once.
`--privileged` lets the sandbox service sandbox tests create namespaces. It gives the job containers
full access to your Docker host, so drop it if you'd rather not, and expect those tests to fail.

What a local pass leaves unchecked:

- **Forbidden text in added lines and in your pull request's text.** Its pattern list is a repository
  secret you don't have, so both jobs pass with a warning and the merge queue runs the checks.
- **The self-host smoke and image jobs** (`selfhost.yml`, `image.yml`). They aren't in `ci.yml`.
- **The end-to-end suite** (`e2e.yml`), which needs a preview deployment.

`selfhost/smoke.sh` boots the self-host stack and sends one chat turn; CI runs it when `selfhost/` or the
image changes. The end-to-end suite runs against a preview deployment and needs maintainer approval, so
it runs only for branches in this repository.

For `sandbox/`, run `make venv` and `make test` in that directory (`sandbox/README.md` has
the details).

## Fork the project

You don't need to contribute changes back. `README.md` lists the hosted services the app expects and
the environment variable for each. `AGENTS.md` maps the codebase for coding agents.

## Code of conduct

All participants follow the [Code of Conduct](CODE_OF_CONDUCT.md).
