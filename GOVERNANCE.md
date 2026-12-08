# Governance

## Who decides what merges

Current AI maintains Alpha. Its maintainers are the `@currentai-org/current-ai` team on GitHub
(`.github/CODEOWNERS`). A maintainer decides whether a pull request goes into the merge queue, and the
queue merges it only when every required check on `main` passes (`CONTRIBUTING.md` describes them). The
direction of the project, including what its hosted install runs, is Current AI's
call.

## Becoming a maintainer

Today every maintainer works at Current AI, and there is no written process yet for an outside
contributor to become one. Contributions don't need it: anyone can open issues and pull requests, and a
pull request from outside merges through the same queue and checks.

## Forking

The code Current AI wrote is under the MIT licence (`LICENSE`), and the parts that descend from Hugging
Face's chat-ui stay under Apache-2.0 (`web/LICENSE.chat-ui`). Both let anyone fork Alpha, change it, run
it and keep running it, with no permission needed and no obligation to send changes back. If Current AI
stops maintaining Alpha, or takes it somewhere you don't want to go, a fork can carry on.
