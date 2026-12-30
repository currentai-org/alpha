# The Code review check in another repository

`.github/workflows/pr-review.yml` reviews every pull request into `main` here: a model reads the change,
posts its findings in one comment, and its verdict is the `Code review` check. Any repository in the
organization gets the same check by calling that workflow.

## Adding it to a repository

```
.github/add-code-review.sh <owner>/<repo>
```

It creates the repository's `review` label and opens a pull request that adds
`.github/workflows/code-review.yml`, a caller of about twenty lines pinned to the newest release here:
its commit, with the tag as a comment. The repository's Dependabot, with the `github-actions` ecosystem
on, moves that pin with each release, as it does for any action pinned that way. A repository without
that Dependabot entry keeps the reviewer it was set up with. The script refuses a release older than the
callable reviewer.

An admin then does two things the script leaves alone, because each changes who can do what:

1. Gives the review its sign-in to Claude (next section). Do it before the caller merges: until then, the
   check fails on every pull request from the repository's own branches.
2. Adds `Code review / Code review` to the required status checks of the ruleset on the default branch.

In the calling repository the check is named `Code review / Code review`, the caller's job and then the
called one. The caller passes `enforce: "true"`, so a blocking or unfinished review fails the check, and so
does a missing key. A merge gate reads only the check's colour, and a caller has no merge queue to look
closer. A pull request from a fork gets no secrets and no identity, so it gets a notice that it was not
reviewed and a green check, as here. A caller that needs the verdict in a job of its own
reads the called job's `verdict` output: `0` is clean, and empty means nothing was reviewed.

## Signing in to Claude

The review stores no key. Each run asks GitHub for a signed statement of what it is, and trades it for a
Claude token that lasts minutes. This is
[workload identity federation](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation).
Two organization variables name the federation rule: `REVIEW_FEDERATION_RULE_ID` and
`REVIEW_FEDERATION_ORGANIZATION_ID`. They are identifiers, not secrets.

The caller's job must grant `id-token: write`, or GitHub refuses to start the review, with a stored key too. A
caller written before the review asked for it needs that one line under `permissions`, in the same pull request
that moves its pin. A Dependabot pull request that moves the pin alone fails its review check; push the line to
its branch. `.github/add-code-review.sh <owner>/<repo>` says whether a repository's caller has it.

The rule accepts a run only when all of these claims match exactly:

| Claim                 | Value                                                                        |
| --------------------- | ---------------------------------------------------------------------------- |
| `job_workflow_ref`    | `currentai-org/alpha/.github/workflows/pr-review.yml@` and the pinned commit |
| `repository_owner_id` | the organization's numeric id                                                |
| `event_name`          | `pull_request`                                                               |

`job_workflow_ref` is the file and commit GitHub ran the job from. A branch that edits its caller, or calls
the review from another branch, carries a different value and gets no token. Leave `sub` out of the rule:
newer repositories write it with numeric ids in it, and older ones don't.

Moving callers to a newer reviewer therefore starts in the Claude Console, where an admin adds the new
commit to the rule. Once every caller has moved, the old commit comes out.

A repository without the rule can use a stored key instead: the secret `DOPPLER_TOKEN_REVIEW`, a read-only
service token of the Doppler config that holds `REVIEW_ANTHROPIC_API_KEY` and nothing else, one token per
repository. Where both are set the run's identity is tried first, and the log of the `Review` step says
which one signed in.

## Public and private repositories

The reviewer is told whether GitHub reports the repository as public or private. In a public one it blocks
text that strangers should not read, such as a private host name or how a bug was found. In a private one it
does not. A private repository that will be made public passes `public_rules: "true"` beside `enforce`, and
its text is held to the public rules from then on.

## Dependabot's pull requests

A run Dependabot starts is not reviewed, and the check fails. To get the review, add the `review` label to
the pull request: that run is yours, so it can sign in. When Dependabot pushes again, remove the label and
add it back. Here, the merge queue also refuses a Dependabot head nobody reviewed or approved.

The caller the script writes runs on pull requests only. A repository with a merge queue adds the
`merge_group` event to it, as `.github/workflows/code-review.yml` does here, and the review then checks that
every pull request in the batch was reviewed (`.github/pr-review-queue-check.sh`).

## How it works

The reviewer runs from the commit that defines the job (`job.workflow_repository` at `job.workflow_sha`),
checked out sparsely into `.reviewer/`. That is the commit the caller pinned, whatever `main` holds now, and
this repository pins one too. The change under review is the caller's own checkout.

## Why a called workflow

Three ways were compared for giving every repository this check:

- **A called workflow (chosen).** One reviewer, a twenty-line caller per repository that pins the
  reviewer it runs, and a check that works on the organization's current GitHub plan.
- **An organization ruleset that requires a workflow.** It would need no file in each repository, but the
  "Require workflows to pass before merging" rule is documented for GitHub Enterprise Cloud only, and the
  organization is on the Team plan.
- **A bootstrap script that copies the whole workflow, or a template repository.** Each copy is two hundred
  lines that drift from this one the day after they are made, and a template only reaches repositories
  created from it. The script above keeps the one-command setup and copies only the caller.
