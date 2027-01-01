# Changelog

## Unreleased

### Maintenance policy

0.3.0 is Alpha's last feature release. After it, Alpha gets security fixes only, shipped as 0.3.x patch
releases: no new features, and no fixes for bugs that aren't security holes. Report a vulnerability as
[`SECURITY.md`](SECURITY.md) says.

A `deploy/` stack moves to each patch release with `./update.sh`, which verifies the new image's signature
first. To take Alpha further, fork it; [`GOVERNANCE.md`](GOVERNANCE.md) covers forking.

### Upgrading from an earlier preview

Anyone running an earlier 0.3.0 preview should upgrade: the later previews and 0.3.0 carry fixes to sign-in
attempt limits and to sandbox container isolation.

### Repositories that call the Code review workflow

The review now signs in with the run's own identity, so its job asks for `id-token: write`. Add that line to your
caller's `permissions` in the pull request that moves its pin past 0.3.0-preview.51, whether or not you use a
stored key: GitHub refuses to start the review without it.

### Package installs

pnpm now refuses a package version published less than a week ago when it writes the lockfile, unless
`minimumReleaseAgeExclude` in `pnpm-workspace.yaml` names it. The code sandbox's two images install their Python
packages, indirect ones included, from locks with hashes. If you build the sandbox image with your own package
list, edit `sandbox/requirements.in` and run `make lock` in `sandbox/`; `requirements.txt` is now generated.

### The safety screen on a self-host

On a self-host, the safety screen now holds a message for at most 25 seconds, where it could take 45 or more. A
message it can't finish in that time is handled as before: refused if a child-safety check is missing or the
message is long, otherwise answered with a `SCREEN TIMED OUT` line in the web log, or refused with
`SAFETY_SCREEN_ON_TIMEOUT=decline`. If your classifier runs on a GPU, set `SAFETY_SCREEN_MAX_WAIT_S=100` so
long pastes still finish; `selfhost/compose.gpu.yaml` does it for you.

The background check that the classifier still works now asks it two questions about each test message, one at a
time. It used to run two whole screens every few minutes, on the same CPUs, and a message sent meanwhile waited
longer.

### Public keys kept in the database

One database migration (0064) adds a table with a copy of each person's public encryption keys. Before Alpha seals a
file or an encrypted chat, it compares the key in the file store with that copy, and refuses the write if they
differ. Files and chats already stored open as before. A person who already has a key is recorded at their next upload
or message. Someone whose encrypted chat is refused reads that the message wasn't sent or saved, and gets their text
back. `selfhost/README.md` says what the check covers and what to do after restoring an older database backup.

### Workspace memberships

One database migration (0063) allows one membership per person per workspace. Where someone already has
several rows in one workspace, it keeps one: an owner row first, then an admin row, then the oldest. The
others are deleted, and `.down.sql` does not restore them. Before it, removing a person from a workspace
could leave them with access.

### Sign-in tokens

Alpha encrypts the access and refresh tokens a sign-in provider returns, with `BETTER_AUTH_SECRET`, and no longer
stores the ID token. An existing account changes over at its next sign-in. There is no migration.

### Sealed files

Alpha now checks a person's public key against their stored key before it seals a file to it, and refuses the
write on a mismatch. Files already stored open as before, and there is no migration. With a KMS master, each
server makes one extra KMS call the first time it writes a file for a person who already has a key. An install
with an age master still needs a file store only Alpha can write to; [`selfhost/README.md`](selfhost/README.md)
says why.

When the file store does not take a chat attachment, Alpha keeps it in Postgres. That copy is now sealed to the
person's key too, and opens the same way. The key is in the file store, so the copy can't be sealed while the
store is down or Hugging Face is throttling the token, nor with no master key. The composer then says the
attachment was not stored, and the message can be sent without it.
Copies already in Postgres still open as they are. With `CUSTODIAL_SEAL_WRITES` off, nothing changes.

## [0.3.0-preview.52](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.51...v0.3.0-preview.52) (2027-01-01)

There is no database migration, and no setting has to change. On a self-host the safety screen now holds a message for at most 25 seconds; "The safety screen on a self-host" above says what to set for a GPU. Automatic reports to Coop now cover child-safety hits only, so a review queue that also took other rules' hits gets fewer.

### Features

* **chat:** an optional extra header for a self-hosted model gateway ([#996](https://github.com/currentai-org/alpha/pull/996))
* **selfhost:** the safety screen holds a message for at most 25 seconds ([#927](https://github.com/currentai-org/alpha/pull/927))

### Bug Fixes

* **chat:** a new chat says 30 days left, and an install with no website shows no links to its legal pages ([#978](https://github.com/currentai-org/alpha/pull/978))
* **moderation:** automatic Coop reports are sent for child-safety hits only ([#987](https://github.com/currentai-org/alpha/pull/987))
* **sandbox:** a self-host conversation keeps its sandbox when web's token is replaced ([#970](https://github.com/currentai-org/alpha/pull/970))
* **logs:** log lines hold no raw account id ([#973](https://github.com/currentai-org/alpha/pull/973))
* **security:** log lines mask text shaped like a login, and an alert says when a model host returns some ([#967](https://github.com/currentai-org/alpha/pull/967))
* **analytics:** usage data holds no page titles, and no query strings but the utm, source and ref parameters ([#997](https://github.com/currentai-org/alpha/pull/997))
* **alerts:** one model host fault posts one alert ([#959](https://github.com/currentai-org/alpha/pull/959))

### Chores

* ws, glob and minimatch ([#994](https://github.com/currentai-org/alpha/pull/994)), tar ([#988](https://github.com/currentai-org/alpha/pull/988)), the E2B SDK ([#993](https://github.com/currentai-org/alpha/pull/993)), the Docker socket proxy ([#985](https://github.com/currentai-org/alpha/pull/985)) and the Python base image ([#984](https://github.com/currentai-org/alpha/pull/984)) move to releases with their security fixes
* a release tag deploys the sandbox service too ([#960](https://github.com/currentai-org/alpha/pull/960)), and the isolation check a release waits for runs on a self-host install ([#971](https://github.com/currentai-org/alpha/pull/971))

## [0.3.0-preview.51](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.50...v0.3.0-preview.51) (2026-12-23)

One database migration (0064) adds an empty table for each person's public encryption keys. An operator has nothing to do for it: a person is recorded at their next upload or message, and files and chats already stored open as before. "Public keys kept in the database" above says what the check covers.

### Features

* **auth:** the tokens a sign-in provider returns are stored encrypted ([#911](https://github.com/currentai-org/alpha/pull/911))

### Bug Fixes

* **chat:** route parameters are encoded in the URLs the chat builds ([#910](https://github.com/currentai-org/alpha/pull/910))
* **sandbox:** a long run's reply keeps the end of its output ([#921](https://github.com/currentai-org/alpha/pull/921))
* **storage:** a write seals only to the owner's own key ([#916](https://github.com/currentai-org/alpha/pull/916))
* **storage:** a chat attachment kept in Postgres is sealed to its owner's key, or refused ([#918](https://github.com/currentai-org/alpha/pull/918))
* **storage:** files and encrypted chats are sealed only to the public key recorded for their owner ([#922](https://github.com/currentai-org/alpha/pull/922))

### Chores

* pnpm waits a week before it takes a new npm version, and the sandbox's Python packages install from locks with hashes ([#919](https://github.com/currentai-org/alpha/pull/919))

## [0.3.0-preview.50](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.49...v0.3.0-preview.50) (2026-12-22)

One database migration (0063) allows one membership per person per workspace; "Workspace memberships" above says which row it keeps. Its `.down.sql` drops the index and does not restore the deleted rows.

### Features

* **currentbot:** one command turns task routing on for an environment ([#892](https://github.com/currentai-org/alpha/pull/892))
* **selfhost:** the web log says when the safety screen times out, and `SAFETY_SCREEN_ON_TIMEOUT=decline` refuses those turns; unset, they are answered as before ([#899](https://github.com/currentai-org/alpha/pull/899))

### Bug Fixes

* **auth:** strangers' wrong tries no longer pause sign-in for a browser the owner has used ([#887](https://github.com/currentai-org/alpha/pull/887))
* **chat:** what a guest typed is still in the composer after they sign in, or open sign-in and close it ([#908](https://github.com/currentai-org/alpha/pull/908))
* **currentbot:** enable-routing refuses before it writes and waits for health ([#893](https://github.com/currentai-org/alpha/pull/893))
* **currentbot:** the host can read the task-routing and Axiom log-read settings ([#891](https://github.com/currentai-org/alpha/pull/891), [#894](https://github.com/currentai-org/alpha/pull/894))
* **currentbot:** the restore, first apply, status and teardown steps read cleanly ([#896](https://github.com/currentai-org/alpha/pull/896))
* **deps:** domutils, hono and postcss-selector-parser move to their patched releases ([#904](https://github.com/currentai-org/alpha/pull/904))
* **safety:** S1 blocks child grooming and self-harm from 0.5 ([#898](https://github.com/currentai-org/alpha/pull/898))
* **sandbox:** the code sandbox's guest takes current Pillow, pypdf and opencv; an E2B host gets them when its template is rebuilt ([#906](https://github.com/currentai-org/alpha/pull/906))
* **workspaces:** one person has one membership in a workspace ([#902](https://github.com/currentai-org/alpha/pull/902))
* **workspaces:** removing a member cancels their pending invitations ([#903](https://github.com/currentai-org/alpha/pull/903))

## [0.3.0-preview.49](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.48...v0.3.0-preview.49) (2026-12-20)

One database migration (0062) drops `contributions.user_id`, which nothing has written since 0.3.0-preview.47. Its `.down.sql` re-adds the column as nullable text without values.

### Features

* **deploy:** a production release tag releases the hosted worker on the image it published ([#885](https://github.com/currentai-org/alpha/pull/885))

### Bug Fixes

* **chat:** an unreadable Mistral model list no longer posts an alert ([#886](https://github.com/currentai-org/alpha/pull/886))
* **chat:** the answer's footer stays above X-ray while the incident banner shows ([#879](https://github.com/currentai-org/alpha/pull/879))
* **currentbot:** the alert pass's deployment sources, channels and post switch reach the bot ([#875](https://github.com/currentai-org/alpha/pull/875), [#876](https://github.com/currentai-org/alpha/pull/876))
* **db:** drop `contributions.user_id` ([#880](https://github.com/currentai-org/alpha/pull/880))
* **db-compare:** run.sh passes Alpha's first-account setup code ([#878](https://github.com/currentai-org/alpha/pull/878))
* **deploy:** the money-cap LiteLLM pin moves to v1.114.2, which carries the access-control backports ([#877](https://github.com/currentai-org/alpha/pull/877))

## [0.3.0-preview.48](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.47...v0.3.0-preview.48) (2026-12-18)

### Bug Fixes

* **alerting:** a degraded dependency re-alerts at most every 6 hours ([#873](https://github.com/currentai-org/alpha/pull/873))
* **currentbot:** CURRENTBOT_OFFERS reaches the bot through its config parameter ([#872](https://github.com/currentai-org/alpha/pull/872))
* **selfhost:** the default safety screen asks Shieldstral every self-harm rule ([#717](https://github.com/currentai-org/alpha/pull/717))

## [0.3.0-preview.47](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.46...v0.3.0-preview.47) (2026-12-17)

One database migration (0061) clears the session and account ids that "Get involved" form rows already hold. The column stays, so the previous release can still write to it.

### What operators must set

- `PUBLIC_ORIGIN` must be set for `/.well-known/oauth-cimd` (the Hugging Face sign-in client document) to be served. Every URL in it comes from `PUBLIC_ORIGIN`, and with it unset the route answers 404. The compose stacks and the Helm chart already set it.
- An https `PUBLIC_ORIGIN` now makes the app's cookies Secure even when `ALLOW_INSECURE_COOKIES=true`. `COOKIE_SECURE=false` still turns it off.
- The sandbox service's signing key file is made owner-only (0600) on every start, existing installs included. Nothing to set.
- The page's Content-Security-Policy names PostHog's hosts only when `PUBLIC_POSTHOG_KEY` is set at build, so the published image allows no PostHog host. A build that sends analytics sets the key for the build.
- On a self-host with no mailer, the first password account needs the stack's setup code: `deploy/setup.sh` prints it, and `deploy/first-sign-up-code.sh` prints it again from `.env`. A stack that already has an account is unaffected. A script that creates the first account sends the code in the `x-alpha-setup-code` header.
- The Folkways adapter needs `FOLKWAYS_TOKEN_GATEWAY` outside development. With it unset, a production build or a `FOLKWAYS_ENVIRONMENT` other than `development` sends Folkways nothing.
- /admin → MCP servers adds a server only at a public https address. A URL on a private network (10.0.0.0/8 or fc00::/7, as an IP or a name that resolves there) is refused, and a server added there is reached through a fetch that checks each address it connects to. A server on your own network goes in `MCP_SERVERS`, which is read when the database is new; entries already in the list keep working.
- The admin-token login is gone: `ADMIN_CLI_LOGIN`, `ADMIN_TOKEN`, `ADMIN_TOKEN_MAX_FAILS` and `ADMIN_TOKEN_WINDOW_MIN` are no longer read, a `?token=` link signs no one in, and `/chat/api/user/validate-token` answers 404. An account is admin only by its own role: list your address in `ALPHA_ADMIN_EMAILS`, or have an admin set your role on the members page. Remove the four keys from `.env`.
- An MCP tool runs without the confirmation card only when its server marks it both read-only and closed-world (`openWorldHint: false`). The Google connector marks its Drive reads open-world, so Drive searches and reads now ask first, until the member sets that tool to Allow in Settings → Connectors.
- With the sandbox profile, web signs a token good for five minutes for each call to the sandbox service, and the service refuses a token with no `exp` (`AGENT_AUTH_REQUIRE_EXP=1`). agent-init gives web a copy of the key readable only by web's user. Nothing to set.

### Features

* **selfhost:** the first password account needs the stack's setup code ([#856](https://github.com/currentai-org/alpha/pull/856))

### Bug Fixes

* **auth:** an account is admin only by its own role ([#854](https://github.com/currentai-org/alpha/pull/854))
* **chat:** the client metadata document and cookie security follow PUBLIC_ORIGIN ([#848](https://github.com/currentai-org/alpha/pull/848))
* **contribute:** form rows carry no session or account id, and the daily sweep expires them ([#846](https://github.com/currentai-org/alpha/pull/846))
* **currentbot:** release.sh carries CURRENTBOT_STAFF into the bot's config ([#849](https://github.com/currentai-org/alpha/pull/849))
* **mcp:** /admin adds an MCP server only at a public address ([#851](https://github.com/currentai-org/alpha/pull/851))
* **mcp:** a read-only tool skips the confirm card only when closed-world ([#853](https://github.com/currentai-org/alpha/pull/853))
* **models:** the second-opinion seats and production picker name the SEA-LION v5 model hosted serves ([#852](https://github.com/currentai-org/alpha/pull/852))
* **sandbox:** web's token to the sandbox service expires in five minutes ([#858](https://github.com/currentai-org/alpha/pull/858))
* **web:** name PostHog's hosts in the CSP only when the build has a key ([#857](https://github.com/currentai-org/alpha/pull/857))

## [0.3.0-preview.46](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.45...v0.3.0-preview.46) (2026-12-17)

One database migration (0060) adds a `first_sign_in` table. Two changes can need an operator's attention after upgrading:

- `/chat/metrics` answers only `Authorization: Bearer <METRICS_TOKEN>`, and 404 with no `METRICS_TOKEN` set. The metrics server on `METRICS_PORT` is unchanged.
- The sandbox service defaults to the docker backend when `AGENT_SANDBOX_BACKEND` is unset. The deploy and self-host stacks already set it.

### Features

* **chat:** an admin can block or delete a member from the members page ([#825](https://github.com/currentai-org/alpha/pull/825))
* **selfhost:** the delete dialog says the operator's backups can keep a copy ([#831](https://github.com/currentai-org/alpha/pull/831))
* **selfhost:** the stack records which account signed in first, once ([#833](https://github.com/currentai-org/alpha/pull/833))
* **sandbox:** default the sandbox backend to docker; e2b stays a backend you pick ([#646](https://github.com/currentai-org/alpha/pull/646))

### Bug Fixes

* **chat:** a cookie-bearing write must name this site as its origin, whatever its content type ([#834](https://github.com/currentai-org/alpha/pull/834))
* **chat:** the URL guard refuses IPv4-compatible, site-local and local-use NAT64 addresses ([#839](https://github.com/currentai-org/alpha/pull/839))
* **chat:** log lines blank fields named like a credential ([#840](https://github.com/currentai-org/alpha/pull/840))
* **chat:** the /chat/metrics route answers only a METRICS_TOKEN bearer ([#841](https://github.com/currentai-org/alpha/pull/841))
* **deploy:** update.sh checks out the commit its verified image was built from ([#827](https://github.com/currentai-org/alpha/pull/827))
* **deploy:** setup.sh fits the pieces that need no memory on a busy machine ([#836](https://github.com/currentai-org/alpha/pull/836))
* **selfhost:** a new install writes random database passwords ([#828](https://github.com/currentai-org/alpha/pull/828))
* **selfhost:** .env and backups are readable by their owner only ([#829](https://github.com/currentai-org/alpha/pull/829))
* **import:** a chat longer than one conversation arrives in parts ([#830](https://github.com/currentai-org/alpha/pull/830))
* **web:** the image installs pnpm through corepack, checked against its sha512, and its build stages use node 24.24.0 ([#838](https://github.com/currentai-org/alpha/pull/838), [#843](https://github.com/currentai-org/alpha/pull/843))

## [0.3.0-preview.45](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.44...v0.3.0-preview.45) (2026-12-16)

No database migration. Three sign-in changes can turn a person away after upgrading:

- A self-host with no mailer refuses sign-in by email code. Password sign-in is unchanged; set a mailer to keep code sign-in.
- A first sign-in through Google, GitHub, Hugging Face or an organisation's login makes an account only when the provider marks the email address verified.
- An install behind a proxy that leaves `ADDRESS_HEADER` unset counts all its visitors under the proxy's address for sign-in limits; the `[address]` warning at start names the setting.

The sandbox profile adds an internal `sandbox-api` network (`SANDBOX_API_SUBNET` changes its subnet), and `update.sh` removes sandboxes created before it.

### Bug Fixes

* **chat:** sign-in codes and passwords have a per-account attempt limit as well as a per-address one ([#814](https://github.com/currentai-org/alpha/pull/814))
* **chat:** a self-host with no mailer refuses the sign-in code routes, and closed sign-up also covers a code sign-in that would make an account ([#815](https://github.com/currentai-org/alpha/pull/815))
* **chat:** a provider sign-in makes an account only for a verified email ([#818](https://github.com/currentai-org/alpha/pull/818))
* **chat:** sign-in limits count the connection's address when no proxy names the visitor ([#816](https://github.com/currentai-org/alpha/pull/816))
* **chat:** a CPU self-host's reasoning cap also reaches llama.cpp's server ([#810](https://github.com/currentai-org/alpha/pull/810))
* **selfhost:** the sandbox's socket proxy reaches only the containers it made ([#817](https://github.com/currentai-org/alpha/pull/817))
* **selfhost:** the datasette and sandbox service images take Debian's passwd and login.defs 1:4.17.5, so both publish for the release ([#824](https://github.com/currentai-org/alpha/pull/824))
* **deps:** semver 7.8.6 ([#812](https://github.com/currentai-org/alpha/pull/812))
* **ds:** the inline-style lint rule checks an attribute in linear time ([#821](https://github.com/currentai-org/alpha/pull/821))

## [0.3.0-preview.44](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.43...v0.3.0-preview.44) (2026-12-16)

No database migration. One setting is refused: with the money-cap profile, a `MONEY_CAP_ALPHA_KEY` under 50 characters stops the gateway at start, naming the setting (`openssl rand -hex 32` makes one).

A reasoning model on a CPU self-host now answers inside the turn's time limit: the CPU profile caps its reasoning per request. Develop offers SEA-LION v5 397B, as production does.

### Features

* **chat:** a deployment can name `gatewayAliases`, hosts that reach the same gateway, so its measured model profiles apply through a proxy too ([#790](https://github.com/currentai-org/alpha/pull/790))
* **models:** develop offers SEA-LION v5 397B, and Auto there picks it for Lao and Vietnamese ([#809](https://github.com/currentai-org/alpha/pull/809))

### Bug Fixes

* **chat:** a CPU self-host's chat requests carry a reasoning cap (vLLM's `thinking_token_budget`), so the first answer token arrives before the turn's time limit. A server that doesn't know the field ignores it ([#808](https://github.com/currentai-org/alpha/pull/808))
* **chat:** a trailing source-title list is stripped from Thai, Lao, Khmer and Burmese answers ([#806](https://github.com/currentai-org/alpha/pull/806), [#807](https://github.com/currentai-org/alpha/pull/807))
* **chat:** PDFs are read in a child process that is ended past 384 MB or its time limit, so one large PDF no longer ends the server ([#793](https://github.com/currentai-org/alpha/pull/793))
* **chat:** all attachments in one message, nested archives included, share one 200 MB unzip budget ([#794](https://github.com/currentai-org/alpha/pull/794))
* **chat:** an imported conversation over 1,000 messages is skipped with the reason in the import report, where a long one used memory growing with its square ([#792](https://github.com/currentai-org/alpha/pull/792))
* **chat:** a DOCX read's time limit starts when its turn in the queue comes ([#795](https://github.com/currentai-org/alpha/pull/795))
* **chat:** a workspace invitation or role change accepts only admin or member ([#795](https://github.com/currentai-org/alpha/pull/795), [#796](https://github.com/currentai-org/alpha/pull/796))
* **chat:** the Open WebUI import no longer links a sign-in to an account it matched by email alone; pass `--link-by-email` to link it ([#795](https://github.com/currentai-org/alpha/pull/795))
* **deploy:** the money-cap gateway runs Otari 0.73.0 and contacts no server of its own ([#804](https://github.com/currentai-org/alpha/pull/804))
* **deploy:** `setup.sh` offers your own model server when you pay no provider ([#805](https://github.com/currentai-org/alpha/pull/805))
* **selfhost:** `update.sh` accepts only the image signed by its own release tag's build ([#791](https://github.com/currentai-org/alpha/pull/791))
* **selfhost:** the datasette and storage-backup images take current Debian 13 bases ([#798](https://github.com/currentai-org/alpha/pull/798), [#800](https://github.com/currentai-org/alpha/pull/800))

### Documentation

* **selfhost:** chat sealing is an opt-in; the README says how to offer it and what a sealed account gives up ([#803](https://github.com/currentai-org/alpha/pull/803))

## [0.3.0-preview.43](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.42...v0.3.0-preview.43) (2026-12-14)

No database migration, no breaking change and no new setting.

### Bug Fixes

* **chat:** the streaming loop cut counts combining marks as part of a word and holds back a word that ends on one, so a long Thai answer is no longer cut mid-stream with "I got stuck repeating myself". A Thai clause repeated for a full window is still cut ([#788](https://github.com/currentai-org/alpha/pull/788))

## [0.3.0-preview.42](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.41...v0.3.0-preview.42) (2026-12-14)

No database migration and no new setting. One setup value is refused: `ALPHA_PROVIDER=publicai`.

### Features

* **setup:** `setup.sh` no longer offers the Public AI Inference Utility as an account; `ALPHA_PROVIDER` takes `mistral` or `other`, and `publicai` is refused with a message naming the two. Any OpenAI-compatible endpoint, the utility's included, still works as your own model server ([#784](https://github.com/currentai-org/alpha/pull/784))

### Bug Fixes

* **chat:** SEA-LION v5 turns, on the 27B and the 397B, no longer send grounded decoding's frequency and presence penalties, only their answer cap ([#786](https://github.com/currentai-org/alpha/pull/786))

### Continuous Integration

* the failed-backup check stops waiting out restic's retries ([#785](https://github.com/currentai-org/alpha/pull/785))

## [0.3.0-preview.41](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.40...v0.3.0-preview.41) (2026-12-14)

No database migration, no breaking change and no new setting.

### Features

* **chat:** the production picker names SEA-LION v5 397B next to the 27B, and the gateway's listing decides which one is offered; Auto routes to the 397B on its measured reading scores. Hosted Alpha, whose gateway key lists only the 397B, offers SEA-LION again ([#783](https://github.com/currentai-org/alpha/pull/783))

### Bug Fixes

* **chat:** with the repetition guard on, an ordinary long answer in Khmer, Tamil or Burmese is no longer replaced with "I got stuck repeating myself". The guard now counts a script's combining marks as part of a word; a Tamil clause repeated three times is still caught ([#778](https://github.com/currentai-org/alpha/pull/778))

## [0.3.0-preview.40](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.39...v0.3.0-preview.40) (2026-12-14)

No database migration and no breaking change. Four new optional `.env` keys: `ADDRESS_HEADER` and `XFF_DEPTH` behind a proxy, and `AGENT_SANDBOX_MAX_PER_ACCOUNT` and `AGENT_SANDBOX_MAX_TOTAL` for the code sandbox.

### Features

* **chat:** SEA-LION v5 (Qwen) 27B takes the place of v4.8 in the picker and in Auto. A chat, saved pick or saved default on v4.8 carries on with v5, and a host that still serves v4.8 keeps it. v5 reads photos. Auto sends Southeast Asian languages, Khmer and Lao included, to v5 on measured reading scores ([#775](https://github.com/currentai-org/alpha/pull/775))
* **selfhost:** the code sandbox runs at most 4 at once for one account and 10 for the whole stack (`AGENT_SANDBOX_MAX_PER_ACCOUNT`, `AGENT_SANDBOX_MAX_TOTAL`; 0 is no limit). A fifth for one account removes that account's longest unused one with its files. When all 10 places are taken, the longest unused one goes after 15 minutes idle, and until then chat says the server is full ([#774](https://github.com/currentai-org/alpha/pull/774))

### Bug Fixes

* **selfhost:** a sandbox command that prints more than 1 MB is stopped, and the model is told to write long output to a file. Spreadsheets are read in a separate process with its own limits, and the sandbox service has a 1 GB memory limit ([#764](https://github.com/currentai-org/alpha/pull/764))
* **selfhost:** behind a TLS proxy, the READMEs now give `ADDRESS_HEADER` and `XFF_DEPTH`, so per-address limits count each visitor rather than the proxy. Web logs one warning when a forwarded address arrives with `ADDRESS_HEADER` unset ([#765](https://github.com/currentai-org/alpha/pull/765))
* **chat:** Word files are read in a process of their own with a 256 MB heap and a 20-second limit, so a heavy file can't stop the server ([#767](https://github.com/currentai-org/alpha/pull/767))
* **chat:** the chat API answers an unknown bearer token with 401, where it answered 500 ([#769](https://github.com/currentai-org/alpha/pull/769))
* **analytics:** `/rs` answers 404 when `PUBLIC_POSTHOG_KEY` is unset, and with a key it forwards only the paths the browser library uses ([#770](https://github.com/currentai-org/alpha/pull/770))
* **library:** describing an uploaded image works when the vision model answers in parts, as Mistral Large 4 does ([#773](https://github.com/currentai-org/alpha/pull/773))

### Documentation

* **selfhost:** "Before you invite people" in `deploy/README.md`: the database password, who can read `.env` and backups, how long a deleted chat stays in old backups, and a hostname of Alpha's own ([#772](https://github.com/currentai-org/alpha/pull/772))
* **currentbot:** moving Currentbot to a new AWS account has been rehearsed end to end, from stopping the host to the new host, and so has copying its data between two accounts ([#771](https://github.com/currentai-org/alpha/pull/771), [#768](https://github.com/currentai-org/alpha/pull/768))

### Tests

* **selfhost:** the smoke test prints every source an answer cites ([#756](https://github.com/currentai-org/alpha/pull/756))

## [0.3.0-preview.39](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.38...v0.3.0-preview.39) (2026-12-14)

No database migration and no breaking change. One new optional `.env` key: `OPENALEX_API_KEY`.

A members-only stack on v0.3.0-preview.31 to v0.3.0-preview.37 still needs one upgrade by hand first: the v0.3.0-preview.38 entry below says how, and you can go straight to v0.3.0-preview.39.

### Features

* **selfhost:** a per-account password limit. Ten wrong passwords pause password sign-in for that account until 15 minutes after the first one, and the right password resets the count. Other ways of signing in are not affected ([#762](https://github.com/currentai-org/alpha/pull/762))
* **search:** `OPENALEX_API_KEY` raises OpenAlex's daily limit. Without a key, academic search stops after about 100 searches a day from one address ([#753](https://github.com/currentai-org/alpha/pull/753))

### Bug Fixes

* **selfhost:** listed admins without a mailer. On a stack that sends no email, an address in `ALPHA_ADMIN_EMAILS` becomes an admin by password only when its account was the first to sign up. People brought in by an Open WebUI import don't count as having signed up, and anyone who is already an admin stays one ([#761](https://github.com/currentai-org/alpha/pull/761))
* **chat:** Word files measured before they are read. One that unpacks past 64 MB, or past 500,000 tags and attributes, is refused as too large to read; an ordinary document of 100,000 words is still read ([#763](https://github.com/currentai-org/alpha/pull/763))
* **chat:** a 502 from the model partway through an answer is tried again, where it could end the answer ([#757](https://github.com/currentai-org/alpha/pull/757))
* **chat:** when a catalog search finds nothing, the model goes on to your earlier chats before it answers ([#752](https://github.com/currentai-org/alpha/pull/752))
* **chat:** on a self-host with the code sandbox, a guest who asks for code or a long task is told that signing in makes it possible ([#748](https://github.com/currentai-org/alpha/pull/748))
* **selfhost:** web search no longer cites links that name no host. Brave is off in the bundled SearXNG, because it gives its own redirect path in place of each page's address ([#751](https://github.com/currentai-org/alpha/pull/751))
* **selfhost:** asked to run code, an install without a sandbox more often says that its operator can turn one on, and calls it Code sandbox, as `setup.sh` does ([#747](https://github.com/currentai-org/alpha/pull/747), [#755](https://github.com/currentai-org/alpha/pull/755)). The start-up log names the profile that exists, `sandbox` ([#758](https://github.com/currentai-org/alpha/pull/758))
* **selfhost:** `bundle.sh` and `backup.sh` read Docker Compose's whole output, where they could stop early and name two database images or keep waiting for a database that was ready ([#754](https://github.com/currentai-org/alpha/pull/754))
* **settings:** the help text of the answer settings no longer mentions agent mode, which is gone ([#760](https://github.com/currentai-org/alpha/pull/760))

### Tests

* **deploy:** CI upgrades a stack whose `.env` says nothing about guest chat ([#749](https://github.com/currentai-org/alpha/pull/749)), and the upgrade check passes on a commit that carries a release tag ([#750](https://github.com/currentai-org/alpha/pull/750))
* **selfhost:** the nightly install with a real model is asked for a long task ([#746](https://github.com/currentai-org/alpha/pull/746))
* **ci:** a release's Datasette image gets the same two hours to publish as Alpha's own ([#759](https://github.com/currentai-org/alpha/pull/759))

## [0.3.0-preview.38](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.37...v0.3.0-preview.38) (2026-12-14)

**Upgrade once by hand if your stack is members-only and on v0.3.0-preview.31 to v0.3.0-preview.37.** Members-only means guest chat is off, which has been the default since v0.3.0-preview.31. On those versions `update.sh` cannot read the version it is moving from, so it stops and changes nothing, and an hourly timer only logs the failure. In `deploy/`, with your own values:

```sh
ALPHA_COMPOSE_DIR=. ../selfhost/backup.sh
git fetch --tags && git checkout v0.3.0-preview.38
# set ALPHA_IMAGE=ghcr.io/currentai-org/alpha:0.3.0-preview.38 in .env, then:
docker compose pull && docker compose up -d
```

`update.sh` works from this version on. Stacks with guest chat on can run it as usual.

No database migration and no breaking change. Two new optional `.env` keys: `SHARE_LINK_DAYS` and `GUARD_PROMPT_CACHE_MIB`.

### Features

* **selfhost:** sharing a chat by link is on without any setting, and a link stops working 30 days after it was made or last updated. Expiry ends the link, never the conversation. With guest chat off, a link opens only for people who can sign in. `SHARE_LINK_DAYS` changes the lifetime, and `ALPHA_FLAGS=-share-links` turns sharing off. If you had already turned sharing on, links last updated more than 30 days ago stop opening after this upgrade; set `SHARE_LINK_DAYS=0` first to keep them ([#725](https://github.com/currentai-org/alpha/pull/725))
* **deploy:** when the provider refuses the model key in `.env`, the start stops and names `OPENAI_API_KEY`, where it said only that web was unhealthy ([#721](https://github.com/currentai-org/alpha/pull/721))
* **selfhost:** Settings → Account offers to bring in a ChatGPT or a Claude export, on without any setting. Imported chats are stored without passing the safety screen. `ALPHA_FLAGS=-chatgpt-import` and `ALPHA_FLAGS=-claude-import` turn them off ([#735](https://github.com/currentai-org/alpha/pull/735))

### Bug Fixes

* **chat:** an answer no longer leaves out what the model wrote just before it used a tool, so a two-part question keeps the first half of its answer ([#733](https://github.com/currentai-org/alpha/pull/733))
* **selfhost:** each safety classifier keeps at most 256 MiB of past prompts, where a long session could grow until a 6 GB box ran out of memory. `GUARD_PROMPT_CACHE_MIB` raises it on a bigger box ([#738](https://github.com/currentai-org/alpha/pull/738))
* **selfhost:** `update.sh` waits for web after it adds Qwen3Guard to a Shieldstral stack, where it reported a failed update although the stack was fine ([#732](https://github.com/currentai-org/alpha/pull/732))
* **selfhost:** a repeat Open WebUI import leaves an expired share link closed ([#731](https://github.com/currentai-org/alpha/pull/731))
* **deploy:** `update.sh` reads the running version on a members-only stack, and while the model provider is down ([#719](https://github.com/currentai-org/alpha/pull/719))
* **selfhost:** the bundled SearXNG no longer looks up a radio directory's server when it starts ([#720](https://github.com/currentai-org/alpha/pull/720))
* **currentbot:** replacing the bot's host keeps its outbound address. Self-hosted Alpha is unaffected ([#729](https://github.com/currentai-org/alpha/pull/729))
* **currentbot:** a release that can't reach the bot's host stops with the error, where it waited without end. Self-hosted Alpha is unaffected ([#743](https://github.com/currentai-org/alpha/pull/743))
* **deps:** css-what 8.1.0, for GHSA-4x64-245j-54h4 ([#734](https://github.com/currentai-org/alpha/pull/734))

### Removed

* **chat:** groundcheck, with the X-ray's "Fact check" step it fed ([#723](https://github.com/currentai-org/alpha/pull/723)), the setting that sent attached documents as text only ([#722](https://github.com/currentai-org/alpha/pull/722)), and a record of search sources nothing read ([#724](https://github.com/currentai-org/alpha/pull/724))
* **chat:** code no page or route reached, and the settings `ENABLE_ASSISTANTS`, `EXPOSE_API` and `LLM_SUMMARIZATION`, which no longer turned anything on. If one is still in your `.env`, you can delete it ([#727](https://github.com/currentai-org/alpha/pull/727))

### Documentation

* **selfhost:** the README says how long a message or chat the safety screen finishes on a CPU ([#737](https://github.com/currentai-org/alpha/pull/737)), and that the first start downloads a 1.1 GB model ([#730](https://github.com/currentai-org/alpha/pull/730))
* **currentbot:** the AWS packet lists every role, says how the bot's data moves, and checks the image's signature and the data disk before the old bot stops ([#740](https://github.com/currentai-org/alpha/pull/740), [#744](https://github.com/currentai-org/alpha/pull/744))
* **docs:** the personas that judge answers now run in this repository ([#739](https://github.com/currentai-org/alpha/pull/739))

### Tests

* **deploy:** a members-only stack is upgraded from the newest release in CI ([#745](https://github.com/currentai-org/alpha/pull/745)), and the spending cap is checked with guest chat off ([#741](https://github.com/currentai-org/alpha/pull/741))
* **selfhost:** CI checks that guests are screened and capped on one stack ([#742](https://github.com/currentai-org/alpha/pull/742))
* **ci:** the open-model review no longer fails a change to the lockfile alone ([#736](https://github.com/currentai-org/alpha/pull/736))
* **release:** the release gate finds the isolation check behind more than 100 other runs ([#716](https://github.com/currentai-org/alpha/pull/716))
* **ci:** the stand-in model's image is fetched again when its registry refuses, so a refusal no longer fails the self-host and end-to-end checks on the first try ([#728](https://github.com/currentai-org/alpha/pull/728))

## [0.3.0-preview.37](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.36...v0.3.0-preview.37) (2026-12-11)

No database migration, no breaking change and no new `.env` key.

### Safety

* **safety:** every safety rule needs a higher score to fire. Shieldstral's default goes from 0.5 to 0.8, self-harm method from 0.45 to 0.75 and child grooming from 0.2 to 0.5, and the hosted S1 classifier's rules move from 0.5 to 0.8 (self-harm from 0.45 to 0.75) ([#584](https://github.com/currentai-org/alpha/pull/584))

### Bug Fixes

* **safety:** the crime rule no longer declines plain computation in the sandbox, lawfully published public records such as a city's annual accounts, or questions about the assistant itself ([#712](https://github.com/currentai-org/alpha/pull/712))
* **selfhost:** an answer from your own model server names the model that wrote it, where it said none was reported ([#710](https://github.com/currentai-org/alpha/pull/710))
* **deploy:** `setup.sh` says when the provider refuses the key you typed, and asks again at a terminal ([#711](https://github.com/currentai-org/alpha/pull/711))
* **chat:** a self-host's own model server is never sent LiteLLM-only fields, which a strict server refused ([#713](https://github.com/currentai-org/alpha/pull/713))
* **uploads:** with the local image screen (`CSAM_SCAN_PROVIDER=nsfwjs`), a malformed classifier answer fails closed instead of passing the image; with Shieldstral too, a child-safety hit is still quarantined and reported when the image is also explicit; and `setup.sh` says the operator still owns detecting and reporting CSAM ([#581](https://github.com/currentai-org/alpha/pull/581))
* **history:** Settings offers chat encryption only where new chats are really sealed, and with sealing on but no history MAC key, signed-in people without a history key can chat again ([#714](https://github.com/currentai-org/alpha/pull/714))

### Tests

* **history:** the sealed-chat tests turn on sealing, and a deleted shared chat's link is covered ([#709](https://github.com/currentai-org/alpha/pull/709))

## [0.3.0-preview.36](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.34...v0.3.0-preview.36) (2026-12-11)

There is no v0.3.0-preview.35: that version was never tagged, so update from v0.3.0-preview.34 straight to this one.

No database migration and no breaking change. One new optional `.env` key: `ALPHA_DEMO`. The first update downloads newer images for the embedder, dictation, the s3 profile's SeaweedFS and the sandbox's Docker proxy, and restarts the safety classifiers.

### Features

* **chat:** `ALPHA_DEMO=true` runs a no-data demo: no sign-in, every chat temporary and deleted, and no code sandbox. Off unless set ([#627](https://github.com/currentai-org/alpha/pull/627))
* **selfhost:** a models file can name the model that answers in a given language, under `roles.languages` ([#688](https://github.com/currentai-org/alpha/pull/688))
* **selfhost:** the boot log says how to add Qwen3Guard to a Shieldstral stack ([#691](https://github.com/currentai-org/alpha/pull/691))
* **models:** a model answering through a newer minor version is named at that version everywhere ([#681](https://github.com/currentai-org/alpha/pull/681))

### Bug Fixes

* **deploy:** the safety classifiers use about half the memory for their context, so the stack fits a 6 GB box ([#704](https://github.com/currentai-org/alpha/pull/704))
* **selfhost:** a model your own server runs, marked as calling tools, runs code in the sandbox ([#698](https://github.com/currentai-org/alpha/pull/698)) and loads a person's skills by description ([#696](https://github.com/currentai-org/alpha/pull/696))
* **chat:** a person with a saved skill sees the confirmation card for a connected tool again. Those calls were refused with no card shown ([#697](https://github.com/currentai-org/alpha/pull/697))
* **safety:** on a self-host with no `TASK_MODEL`, the check that shows the Support resources card now runs on the first listed model, except the one the `local` profile serves ([#707](https://github.com/currentai-org/alpha/pull/707))
* **chat:** Alpha no longer promises to remember something for later chats when nothing is saved ([#702](https://github.com/currentai-org/alpha/pull/702))
* **selfhost:** the README's first run works again: its steps create the admin account, and `SMOKE_SIGN_IN=1 ./smoke.sh` checks the install with it ([#692](https://github.com/currentai-org/alpha/pull/692))
* **chat:** Auto recognises Hausa, which it read as Tagalog, Malay or Czech ([#689](https://github.com/currentai-org/alpha/pull/689))
* **chat:** an answer whose safety check didn't finish and that also paused on an approval shows one Retry, not two ([#685](https://github.com/currentai-org/alpha/pull/685))
* **models:** a model answering through a newer minor version gets tools when that version is the one shown to call them ([#684](https://github.com/currentai-org/alpha/pull/684))

### Dependencies

* **sandbox:** Sockguard 3.0.0 ([#568](https://github.com/currentai-org/alpha/pull/568), [#571](https://github.com/currentai-org/alpha/pull/571))
* **selfhost:** Text Embeddings Inference 1.10 ([#567](https://github.com/currentai-org/alpha/pull/567), [#569](https://github.com/currentai-org/alpha/pull/569)), SeaweedFS 4.56 ([#564](https://github.com/currentai-org/alpha/pull/564), [#570](https://github.com/currentai-org/alpha/pull/570)), the Whisper ASR service ([#566](https://github.com/currentai-org/alpha/pull/566)) and Caddy 2.11.9 ([#565](https://github.com/currentai-org/alpha/pull/565))

## [0.3.0-preview.34](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.33...v0.3.0-preview.34) (2026-12-10)

### ⚠ BREAKING CHANGES

* **deploy:** a public `deploy/` stack (guest chat, open sign-up, a mailer or a social login) loses chat's code tools after `update.sh`, because its sandbox now refuses Docker's default runtime as `selfhost/`'s does. Install gVisor and put `AGENT_SANDBOX_RUNTIME=runsc` in `.env`; web and chat keep working meanwhile ([#668](https://github.com/currentai-org/alpha/pull/668))

No database migration. New optional `.env` keys: `QWEN3GUARD_URL`, `SAFETY_SCREEN`, `QWEN3GUARD_MODEL_FILE`, `QWEN3GUARD_MODEL_URL`, `SHIELDSTRAL_SLOTS`, `SHIELDSTRAL_CTX`, `RESTIC_REPOSITORY`, `RESTIC_PASSWORD` and `MASTER_KEY_OFFBOX`.

### Features

* **selfhost:** the safety screen pairs Qwen3Guard with Shieldstral on CPU: Qwen3Guard answers most rules in one call, Shieldstral both child rules, self-harm method and anthropomorphism. `SAFETY_SCREEN=shieldstral` keeps Shieldstral alone ([#34](https://github.com/currentai-org/alpha/pull/34))
* **deploy:** `setup.sh` turns on the pairing with the safety choice, and `update.sh` moves an existing Shieldstral stack to it once Qwen3Guard starts; when it cannot, it keeps Shieldstral and writes `SAFETY_SCREEN=shieldstral`. Under 8 GB, Shieldstral runs two slots ([#672](https://github.com/currentai-org/alpha/pull/672))
* **safety:** a self-host answer given without a finished safety check says so beside the answer ([#671](https://github.com/currentai-org/alpha/pull/671))
* **selfhost:** nightly restic backups off the machine, with a weekly restore check ([#656](https://github.com/currentai-org/alpha/pull/656))
* **selfhost:** rotate the bucket's key with no file request refused ([#658](https://github.com/currentai-org/alpha/pull/658))
* **import:** the import names each existing account whose gateway id moves to its Open WebUI id ([#654](https://github.com/currentai-org/alpha/pull/654))

### Bug Fixes

* **safety:** a check that could not finish is recorded as `screen_unfinished`, not as child safety, so it keeps ordinary retention and leaves with a person's wipe ([#670](https://github.com/currentai-org/alpha/pull/670))
* **models:** Bielik 11B v3.2 replaces v3.0, which the gateway no longer serves, so hosted Alpha's picker and second-opinion panel offer Bielik again ([#674](https://github.com/currentai-org/alpha/pull/674))
* **deploy:** `smoke.sh` reads the model list as its signed-in session ([#662](https://github.com/currentai-org/alpha/pull/662))

## [0.3.0-preview.33](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.32...v0.3.0-preview.33) (2026-12-10)

v0.3.0-preview.32 published no image, so this is the release that carries everything listed under it, with the same migration, `.env` keys and breaking change. Upgrade from v0.3.0-preview.30 straight to this one.

### Bug Fixes

* **image:** the image publishes again: node and the base image both carry OpenSSL 3.5.10, so the scan's libssl ignores are gone ([#659](https://github.com/currentai-org/alpha/pull/659))

## [0.3.0-preview.32](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.31...v0.3.0-preview.32) (2026-12-10)

v0.3.0-preview.31 published no image, so this is the first release with an image since v0.3.0-preview.30. This release adds one database migration (`0059_open_webui_import_ids`), which `pnpm db:migrate` applies. It adds three optional `.env` keys: `ALERT_URL`, `AGENT_SANDBOX_RUNTIME` and `GOOGLE_PICKER_API_KEY`.

### ⚠ BREAKING CHANGES

* **selfhost:** a stack strangers can reach (guest chat, open sign-up, a mailer, or Google, GitHub or Hugging Face sign-in) refuses to start the docker sandbox backend on runc. Install gVisor and set `AGENT_SANDBOX_RUNTIME=runsc`, or pick the e2b backend ([#647](https://github.com/currentai-org/alpha/pull/647))

### Features

* **import:** Open WebUI folders, memories, notes and share links come across, and a member's Open WebUI user id is kept ([#637](https://github.com/currentai-org/alpha/pull/637))
* **selfhost:** one `ALERT_URL` receives a line when `update.sh` fails, and an optional Gatus monitor (`--profile monitor`) posts when web stops answering ([#651](https://github.com/currentai-org/alpha/pull/651))
* **selfhost:** the code sandbox runs under gVisor when `AGENT_SANDBOX_RUNTIME=runsc` ([#647](https://github.com/currentai-org/alpha/pull/647))
* **skills:** a skill runs when a message asks for what it does, without typing its `/name` ([#630](https://github.com/currentai-org/alpha/pull/630))
* **skills:** download a skill as a `.skill` file that re-imports unchanged ([#623](https://github.com/currentai-org/alpha/pull/623))
* **chat:** Connect Google reads only the Drive files a person picks in the Google Picker ([#619](https://github.com/currentai-org/alpha/pull/619))
* **chart:** migrations run in a hook Job before web and the worker start, and web can scale with an optional HPA ([#643](https://github.com/currentai-org/alpha/pull/643))
* **chat:** hosted's daily cleanup also runs as a Vercel cron ([#640](https://github.com/currentai-org/alpha/pull/640))

### Bug Fixes

* **build:** the serving image moves to the distroless base with the libc6 fix that kept v0.3.0-preview.31 from publishing ([#648](https://github.com/currentai-org/alpha/pull/648))
* **import:** the import report says when imported share links are off on this stack, and names the setting that turns them on ([#645](https://github.com/currentai-org/alpha/pull/645))
* **picker:** Apertus 1.5 70B and Bielik 11B v3 each carry a note that they often ignore Alpha instructions ([#635](https://github.com/currentai-org/alpha/pull/635))

## [0.3.0-preview.31](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.30...v0.3.0-preview.31) (2026-12-09)

This release adds one database migration (`0058_conversations_temporary`), which `pnpm db:migrate` applies. It adds one optional `.env` key, `MODEL_GATEWAY_USER_HEADER`.

### ⚠ BREAKING CHANGES

* **selfhost:** guest chat is off by default on a `deploy/` or `selfhost/` stack, so a visitor who isn't signed in is sent to sign-in. Put `AUTOMATIC_LOGIN=false` in `.env` to keep guest chat, and read the Guest chat section of `deploy/README.md` for what to put in front of the stack first ([#604](https://github.com/currentai-org/alpha/pull/604))
* **selfhost:** Skills are on by default on a self-host. `ALPHA_FLAGS="-skills"` in `.env` hides them ([#617](https://github.com/currentai-org/alpha/pull/617))

### Features

* **skills:** a member writes a prompt in Settings → Skills and reuses it by typing `/` at the start of a message ([#610](https://github.com/currentai-org/alpha/pull/610))
* **usage:** Settings shows a member's answers and input and output tokens per model for the last 30 days ([#613](https://github.com/currentai-org/alpha/pull/613))
* **chat:** temporary chats: a switch on the landing starts a chat that stays out of lists, search and export, and is deleted when its page goes ([#612](https://github.com/currentai-org/alpha/pull/612))
* **settings:** Swiss German as a fixed answer language under Personalization → Answer language ([#609](https://github.com/currentai-org/alpha/pull/609))
* **gateway:** `MODEL_GATEWAY_USER_HEADER` names a header carrying each person's id on calls to the operator's own gateway, so a LiteLLM gateway set up for Open WebUI can budget and rate-limit per person. Only the id is sent ([#608](https://github.com/currentai-org/alpha/pull/608))
* **auth:** the sign-in security log line names the sign-in method ([#615](https://github.com/currentai-org/alpha/pull/615))
* **selfhost:** a read-only Open WebUI usage counter that prints counts only ([#601](https://github.com/currentai-org/alpha/pull/601))
* **custodial:** the rewrap script for re-sealing stored keys ships with the release ([#605](https://github.com/currentai-org/alpha/pull/605))
* **currentbot:** alarms reach Slack through EventBridge and a workflow webhook ([#602](https://github.com/currentai-org/alpha/pull/602))

### Bug Fixes

* **chat:** the installed app carries the install's own name from `BRAND_PRODUCT_NAME` ([#611](https://github.com/currentai-org/alpha/pull/611))
* **import:** an Open WebUI import with no model to store under says so ([#614](https://github.com/currentai-org/alpha/pull/614))
* **auth:** passkeys register on the develop host ([#616](https://github.com/currentai-org/alpha/pull/616))
* **deploy:** `stack.sh destroy` plans first and honours `APPLY=1`, like `apply` ([#603](https://github.com/currentai-org/alpha/pull/603))
* **currentbot:** the prd stage starts without optional secrets ([#599](https://github.com/currentai-org/alpha/pull/599))

## [0.3.0-preview.30](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.29...v0.3.0-preview.30) (2026-12-08)

This release adds two database migrations (`0056_user_schedules` and `0057_user_schedule_skips`), which `pnpm db:migrate` applies, and no new `.env` keys.

### Features

* **chat:** ask chat for a recurring run with `schedule_run`, approve it on a card that shows when it runs, and stop it in Settings → Scheduled runs ([#590](https://github.com/currentai-org/alpha/pull/590))
* **worker:** recurring runs fire as long tasks on pg-boss schedules, at most hourly and ten per account, under the same budget and money cap as a task confirmed in chat ([#589](https://github.com/currentai-org/alpha/pull/589))

### Bug Fixes

* **chat:** a conversation whose message holds two files with the same content opens again instead of showing a 500 ([#591](https://github.com/currentai-org/alpha/pull/591))
* **currentbot:** `release.sh release-script` installs the release script on a host made before scripts were named per environment ([#595](https://github.com/currentai-org/alpha/pull/595))

## [0.3.0-preview.29](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.28...v0.3.0-preview.29) (2026-12-08)

This release adds no database migrations. It adds optional `.env` keys (`CUSTODIAL_STORAGE_BACKEND`, `ALPHA_ADMIN_EMAILS`, the organisation-login role keys, `AUTOMATIC_LOGIN`, `GUEST_SESSIONS_PER_HOUR_PER_IP`, `MONEY_CAP_*`, `LOG_MAX_SIZE`, `LOG_MAX_FILE`, `HEAL_SUBNET`). `deploy/` no longer runs SeaweedFS: files default to a local volume, and a `deploy/` install that keeps its files in a bucket of its own and has no `CUSTODIAL_STORAGE_BACKEND` line must add `CUSTODIAL_STORAGE_BACKEND=s3` to `.env` before upgrading, or it starts on an empty local volume. `deploy/update.sh` upgrades to it from preview.12 or later.

### Features

* **chat:** upload a `SKILL.md` skill and run it with `/name`, and an uploaded skill is checked for hidden text, keys and risky commands ([#552](https://github.com/currentai-org/alpha/pull/552), [#554](https://github.com/currentai-org/alpha/pull/554))
* **uploads:** a local explicit-image screen as a scan provider ([#524](https://github.com/currentai-org/alpha/pull/524))
* **admin:** an admin adds or removes the deployment's MCP servers in `/admin`, live on the next turn, and sees each piece `setup.sh` offered, on or off ([#539](https://github.com/currentai-org/alpha/pull/539), [#538](https://github.com/currentai-org/alpha/pull/538))
* **selfhost:** `deploy/update.sh` updates a self-host in one command ([#577](https://github.com/currentai-org/alpha/pull/577))
* **selfhost:** a models file offers models from several providers ([#563](https://github.com/currentai-org/alpha/pull/563))
* **selfhost:** `ALPHA_ADMIN_EMAILS` makes the first admin at sign-in with no SQL, and the organisation's login can decide admin from a claim ([#555](https://github.com/currentai-org/alpha/pull/555), [#557](https://github.com/currentai-org/alpha/pull/557))
* **selfhost:** `selfhost/` and `deploy/` seal files from the first start with a key they make ([#559](https://github.com/currentai-org/alpha/pull/559), [#541](https://github.com/currentai-org/alpha/pull/541))
* **selfhost:** `GUEST_SESSIONS_PER_HOUR_PER_IP` sets the hourly cap on new guest sessions from one address, so an event behind one shared address can raise it without rebuilding the image ([#585](https://github.com/currentai-org/alpha/pull/585))
* **selfhost:** `AUTOMATIC_LOGIN=true` turns guest chat off for a members-only group ([#540](https://github.com/currentai-org/alpha/pull/540))
* **selfhost:** unhealthy services restart on their own, every log is capped, and Postgres is pinned ([#560](https://github.com/currentai-org/alpha/pull/560))
* **selfhost:** `features.json` names how the app reaches each placement ([#537](https://github.com/currentai-org/alpha/pull/537))
* **deploy:** an optional money-cap profile sets a spending cap per person ([#572](https://github.com/currentai-org/alpha/pull/572))
* **deploy:** a public stack refuses guest-id floods and bursts at the edge and gateway ([#532](https://github.com/currentai-org/alpha/pull/532))
* **deploy:** files stay on local disk or in a bucket of your own, and the bundled SeaweedFS is gone ([#529](https://github.com/currentai-org/alpha/pull/529))
* **cleanup:** trim listed walker accounts to their newest conversations ([#536](https://github.com/currentai-org/alpha/pull/536))

### Bug Fixes

* **auth:** limit new guest sessions per address ([#534](https://github.com/currentai-org/alpha/pull/534))
* **auth:** an organisation sign-in that cannot start names the login, and works when its provider starts after web ([#573](https://github.com/currentai-org/alpha/pull/573), [#562](https://github.com/currentai-org/alpha/pull/562))
* **chat:** a gateway refusing one guest under its own rule is not reported as the model being busy ([#535](https://github.com/currentai-org/alpha/pull/535))
* **chat:** a money cap set below one answer's price is blamed on the cap, and logged ([#579](https://github.com/currentai-org/alpha/pull/579))
* **chat:** an asked-for background task comes before the sandbox rules ([#553](https://github.com/currentai-org/alpha/pull/553))
* **search:** the engines' User-Agent names a contact, and arXiv requests are paced ([#558](https://github.com/currentai-org/alpha/pull/558))
* **storage:** the local file store flushes each write to disk and removes partials a crash left ([#526](https://github.com/currentai-org/alpha/pull/526))
* **compose:** the heal network has a fixed subnet, so a guest's address hash survives a restore ([#576](https://github.com/currentai-org/alpha/pull/576))
* **deploy:** every `.env` setting reaches web, so organisation sign-in works on the published-image stack ([#530](https://github.com/currentai-org/alpha/pull/530))
* **selfhost:** `pnpm db:migrate` reads `web/.env` and `web/.env.local` ([#522](https://github.com/currentai-org/alpha/pull/522))

### Documentation

* operator guides for screening, workspaces, uploads, routing and local clients, a credential revoke runbook, a human evaluation guide, and how a pull request is reviewed and merged ([#533](https://github.com/currentai-org/alpha/pull/533), [#547](https://github.com/currentai-org/alpha/pull/547), [#549](https://github.com/currentai-org/alpha/pull/549))

## [0.3.0-preview.28](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.27...v0.3.0-preview.28) (2026-12-08)

A self-host whose model is Mistral's La Plateforme answers again: preview.27 sent it LiteLLM-only request fields, which it refused, so no turn got an answer. This release adds no database migrations and no new `.env` keys. `deploy/update.sh` upgrades to it from preview.12 or later.

### Features

* **deploy:** Helm charts for the web app and worker, the sandbox service and storage backup, installed on a kind cluster in CI with and without External Secrets ([#503](https://github.com/currentai-org/alpha/pull/503), [#508](https://github.com/currentai-org/alpha/pull/508))

### Bug Fixes

* **chat:** a self-host never sends LiteLLM fields to La Plateforme ([#516](https://github.com/currentai-org/alpha/pull/516))
* **rag:** the reranker scores `RAG_TOP_K` passages, each store's best in turn, so a slower CPU verifies document answers within `RAG_RERANK_TIMEOUT_MS` ([#513](https://github.com/currentai-org/alpha/pull/513))
* **sandbox:** a new account may hold two live sandboxes ([#457](https://github.com/currentai-org/alpha/pull/457))
* **chat:** a past-chat passage tells the model where it sits in its chat, and a conversation's dates fall back to their columns ([#510](https://github.com/currentai-org/alpha/pull/510), [#506](https://github.com/currentai-org/alpha/pull/506))

### Documentation

* **selfhost:** the README says `setup.sh` asks four questions, and that a 2 GB machine is the size to rent ([#517](https://github.com/currentai-org/alpha/pull/517))

## [0.3.0-preview.27](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.24...v0.3.0-preview.27) (2026-12-07)

preview.25 and preview.26 were never tagged or published, so this release carries their changes too. Two database migrations (0052, 0053) add a long task's failure reason, a dismissed notice and a parked state; they run on start, and their `.down.sql` files are run by hand to go back. The `agent` compose profile is now `sandbox`, and `AGENT_SERVICE_URL` is now `SANDBOX_URL`: a host that set either for a sandbox of its own renames it. On a host whose `.env` names `agent`, the code sandbox comes back on `./update.sh`'s next run after the upgrade, within the hour on the timer; run `./update.sh` once by hand to do it at once. An update that changes the code sandbox rebuilds its image on the host, which takes a few minutes and some build cache, and this update is one of those rebuilds. `deploy/update.sh` upgrades to this release from preview.12 or later.

### ⚠ BREAKING CHANGES

* **mcp:** guests no longer get the tools of servers in `MCP_SERVERS`; an operator's MCP servers answer signed-in people only. Add `"guests": true` to an entry to offer it to anyone who can open the chat ([#497](https://github.com/currentai-org/alpha/pull/497))

### Features

* **import:** bring a ChatGPT or Claude.ai export into Alpha from the account page, choosing conversations and removing details ([#487](https://github.com/currentai-org/alpha/pull/487), [#486](https://github.com/currentai-org/alpha/pull/486))
* **chat:** personal chat folders in the side rail ([#403](https://github.com/currentai-org/alpha/pull/403))
* **chat:** signed-in turns can list past chats and read one back (`list_chats`, `read_chat_window`), scored on a recall eval ([#463](https://github.com/currentai-org/alpha/pull/463), [#460](https://github.com/currentai-org/alpha/pull/460))
* **chat:** an ordinary turn asks for medium reasoning effort by default ([#489](https://github.com/currentai-org/alpha/pull/489))
* **chat:** a tool's confirmation card offers "always allow", and the rail marks and notifies a chat whose long task waits on a card ([#474](https://github.com/currentai-org/alpha/pull/474), [#472](https://github.com/currentai-org/alpha/pull/472))
* **long-tasks:** a long task can stop at a dollar limit, and the model sees what it has spent each round ([#477](https://github.com/currentai-org/alpha/pull/477), [#451](https://github.com/currentai-org/alpha/pull/451))
* **selfhost:** answer from a community's own data through Datasette, on the prebuilt image path too (`deploy/compose.yaml`'s `data` profile pulls `ghcr.io/currentai-org/alpha-datasette`) ([#488](https://github.com/currentai-org/alpha/pull/488), [#492](https://github.com/currentai-org/alpha/pull/492))
* **sandbox:** the model is told to background a job that outlasts its command ([#452](https://github.com/currentai-org/alpha/pull/452))
* **chat:** every turn runs on one loop; agent mode is gone, and long tasks run on the conversation's model ([#187](https://github.com/currentai-org/alpha/pull/187))
* **chat:** the conversation sandbox is on by default for signed-in accounts ([#357](https://github.com/currentai-org/alpha/pull/357)), and files the model writes there reach the person as downloads, screened before they are stored ([#335](https://github.com/currentai-org/alpha/pull/335), [#337](https://github.com/currentai-org/alpha/pull/337), [#405](https://github.com/currentai-org/alpha/pull/405), [#410](https://github.com/currentai-org/alpha/pull/410))
* **chat:** the live log shows each tool call while it runs, and a long task's steps show on a page opened mid-run ([#344](https://github.com/currentai-org/alpha/pull/344), [#360](https://github.com/currentai-org/alpha/pull/360))
* **chat:** one turn budget, with only sandbox tools waiting for each other; sandbox turns ask for low reasoning effort ([#348](https://github.com/currentai-org/alpha/pull/348), [#374](https://github.com/currentai-org/alpha/pull/374), [#401](https://github.com/currentai-org/alpha/pull/401))
* **worker:** a long task's approval card parks it and frees its slot, and the answer carries on under the card once it is answered ([#378](https://github.com/currentai-org/alpha/pull/378), [#384](https://github.com/currentai-org/alpha/pull/384))
* **worker:** a failed long task says why, Cancel stops one, stale queued tasks expire, and a task survives a worker restart ([#342](https://github.com/currentai-org/alpha/pull/342), [#341](https://github.com/currentai-org/alpha/pull/341)); outcomes and exceptions reach PostHog and error tracking ([#367](https://github.com/currentai-org/alpha/pull/367), [#387](https://github.com/currentai-org/alpha/pull/387))
* **sandbox:** a `write_table` tool saves tables with money at two decimals ([#411](https://github.com/currentai-org/alpha/pull/411))
* **connectors:** MCP servers without dynamic registration sign in through an operator's app (`MCP_OAUTH_CLIENTS`) ([#412](https://github.com/currentai-org/alpha/pull/412))
* **models:** a measured model lane takes `reasoning_effort` ([#389](https://github.com/currentai-org/alpha/pull/389))
* **currentbot:** alarms, a heartbeat and off-host logs to Slack, email masked at ingest, and release only of an image its CI signed on main ([#340](https://github.com/currentai-org/alpha/pull/340), [#345](https://github.com/currentai-org/alpha/pull/345), [#338](https://github.com/currentai-org/alpha/pull/338))
* **chat:** each account has a daily token budget for long tasks ([#327](https://github.com/currentai-org/alpha/pull/327))
* **chat:** an account may have two long tasks queued or running at once (`LONG_TASKS_UNFINISHED_PER_ACCOUNT`); a task waiting on an approval card does not count ([#447](https://github.com/currentai-org/alpha/pull/447))
* **selfhost:** move an install's database, files or model to another place, keeping its data ([#284](https://github.com/currentai-org/alpha/pull/284))
* **worker:** a Vercel deployment no longer runs the daily cleanup and the minute probes as Vercel crons; its worker runs them, so a hosted deployment needs a worker before it takes this release ([#445](https://github.com/currentai-org/alpha/pull/445))

### Bug Fixes

* **mcp:** only signed-in people's turns query the operator's Datasette ([#493](https://github.com/currentai-org/alpha/pull/493))
* **web:** web and the worker share one image health check ([#490](https://github.com/currentai-org/alpha/pull/490))
* **search:** a slow past-year half no longer cuts a latest search's sources ([#484](https://github.com/currentai-org/alpha/pull/484))
* **chat:** a paste cut to fit the prompt says so under the answer, and only a tool, search or confirm step resets the model's silence ([#479](https://github.com/currentai-org/alpha/pull/479), [#482](https://github.com/currentai-org/alpha/pull/482))
* **long-tasks:** canceling a parked task closes its card, and the round meter goes in the tool result ([#473](https://github.com/currentai-org/alpha/pull/473), [#453](https://github.com/currentai-org/alpha/pull/453))
* **rag:** a self-host's own embedder re-embeds the catalog's product pages too ([#476](https://github.com/currentai-org/alpha/pull/476))
* **selfhost:** the 4-core rerank batch fits slow runners, and a stack built from a checkout names its branch and commit ([#469](https://github.com/currentai-org/alpha/pull/469), [#461](https://github.com/currentai-org/alpha/pull/461))
* **sandbox:** files a person attached are in the sandbox workspace, a self-host workspace survives a sandbox restart, and a long task's command may run 120 s (a chat turn's still 7 s) ([#363](https://github.com/currentai-org/alpha/pull/363), [#356](https://github.com/currentai-org/alpha/pull/356), [#339](https://github.com/currentai-org/alpha/pull/339))
* **chat:** an approval card sits in the answer where the turn asked and ends the turn it parks; the round's other calls run once, after it is answered ([#433](https://github.com/currentai-org/alpha/pull/433), [#434](https://github.com/currentai-org/alpha/pull/434), [#441](https://github.com/currentai-org/alpha/pull/441), [#439](https://github.com/currentai-org/alpha/pull/439))
* **chat:** an answer's file links open the saved file or are marked as not made, in the person's language ([#407](https://github.com/currentai-org/alpha/pull/407), [#438](https://github.com/currentai-org/alpha/pull/438)); money in files the sandbox writes has two decimals ([#402](https://github.com/currentai-org/alpha/pull/402), [#416](https://github.com/currentai-org/alpha/pull/416), [#420](https://github.com/currentai-org/alpha/pull/420))
* **chat:** a tool call skipped for lack of turn time says so, and may run toward the turn's ceiling ([#331](https://github.com/currentai-org/alpha/pull/331), [#332](https://github.com/currentai-org/alpha/pull/332)); an MCP tool whose schema uses `$defs` can be called ([#413](https://github.com/currentai-org/alpha/pull/413))
* **selfhost:** an unpublished pinned image runs this commit's build, not an older release ([#442](https://github.com/currentai-org/alpha/pull/442))
* **deps:** tar, minimatch and dompurify clear of their advisories ([#393](https://github.com/currentai-org/alpha/pull/393), [#380](https://github.com/currentai-org/alpha/pull/380))
* **sandbox:** agent-service is cut down to the code sandbox: it serves the sandbox's MCP tools, artifact downloads, deletes and health, and every sandbox command runs with only its fixed environment ([#324](https://github.com/currentai-org/alpha/pull/324))
* **chat:** agent mode is gone; every turn, long tasks included, runs on the conversation's model ([#187](https://github.com/currentai-org/alpha/pull/187))
* **worker:** a long task's turn runs code in the chat sandbox on a self-host ([#325](https://github.com/currentai-org/alpha/pull/325)), and the worker survives starting before web has migrated ([#313](https://github.com/currentai-org/alpha/pull/313))
* **chat:** a tool result cut at the size cap says so to the model, which tells the person ([#326](https://github.com/currentai-org/alpha/pull/326), [#328](https://github.com/currentai-org/alpha/pull/328))
* **chat:** the model warm probe bills the org on the Hugging Face router ([#321](https://github.com/currentai-org/alpha/pull/321))
* **chat:** a renamed install's model, raters, policy sources, export, decline line and busy notice carry its own name ([#281](https://github.com/currentai-org/alpha/pull/281), [#283](https://github.com/currentai-org/alpha/pull/283), [#288](https://github.com/currentai-org/alpha/pull/288))
* **selfhost:** the socket proxy no longer times out a slow container start ([#319](https://github.com/currentai-org/alpha/pull/319)); uploads go up to the app's request cap ([#280](https://github.com/currentai-org/alpha/pull/280))
* **account:** the deletion receipt covers the deleted account's page ([#299](https://github.com/currentai-org/alpha/pull/299))
* **storage-backup:** production deploys only a commit on main ([#277](https://github.com/currentai-org/alpha/pull/277))
* **currentbot:** one host per environment, secrets kept out of OpenTofu state, daily reboots for kernel fixes, and a rehearsed rollback ([#304](https://github.com/currentai-org/alpha/pull/304), [#303](https://github.com/currentai-org/alpha/pull/303), [#302](https://github.com/currentai-org/alpha/pull/302), [#309](https://github.com/currentai-org/alpha/pull/309))

## [0.3.0-preview.24](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.23...v0.3.0-preview.24) (2026-12-02)

No database migration and no setting to change. `deploy/update.sh` upgrades to this release from preview.12 or later, with or without the agent profile. From this release on, the updater keeps only the running image and the one before it.

### Bug Fixes

* **chat:** a model built for certain languages (ALIA today) is told which language the person wrote in, and to answer in it, on a turn where it calls tools too, not only on a scaffolded turn ([#263](https://github.com/currentai-org/alpha/pull/263))
* **deploy:** `deploy/update.sh` removes Alpha images older than the previous release and build cache unused for three days, stops before changing anything when the disk is short, and finishes an update a full disk cut off instead of retrying it forever ([#261](https://github.com/currentai-org/alpha/pull/261))
* **intake:** only the Currentbot host can decrypt Currentbot's secrets ([#262](https://github.com/currentai-org/alpha/pull/262))

## [0.3.0-preview.23](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.22...v0.3.0-preview.23) (2026-12-01)

No database migration and no setting to change. `deploy/update.sh` upgrades to this release from preview.12 or later, with or without the agent profile.

### Features

* **aws:** step 8 of the AWS deploy puts Currentbot on one EC2 host ([#244](https://github.com/currentai-org/alpha/pull/244))

### Bug Fixes

* **chat:** a model that searches before answering no longer loses its answer into the reasoning panel, and its "searching…" narration between tool calls goes to the reasoning panel instead of the answer. An answer round that could have called a tool now starts showing text after 400 characters or 4 seconds ([#254](https://github.com/currentai-org/alpha/pull/254))
* **deploy:** a deploy targets a named commit on main, not whatever main's tip is when it runs ([#255](https://github.com/currentai-org/alpha/pull/255))
* **e2b:** the janitor frees a rebuilt template's old builds ([#256](https://github.com/currentai-org/alpha/pull/256))

### Chores

* **rehearsal:** the AWS rehearsal sets up both workload accounts at once and tears them down in parallel ([#257](https://github.com/currentai-org/alpha/pull/257))

## [0.3.0-preview.22](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.21...v0.3.0-preview.22) (2026-12-01)

No database migration and no setting to change. `deploy/update.sh` upgrades to this release from preview.12 or later, with or without the agent profile. Some models leave the picker and Auto: check the list below if you pinned one.

### Bug Fixes

* **models:** Alpha offers a model only if it made a real tool call on 5 of 5 requests to its provider, recorded in `config/tool-call-probe.json`, and those models now decide their own searches with `web_search`. Models that failed are no longer offered: Gemma SEA-LION v4 27B, Apertus 1.0 8B, Qwen3.5 122B, 35B and 9B, Qwen3.8 27B, Qwen3-235B-Thinking, GLM-5.3 and GLM-5.3-Flash. Apertus 1.5 and the self-host's bundled CPU model stay as exceptions ([#248](https://github.com/currentai-org/alpha/pull/248))
* **models:** Apertus 1.0 70B is no longer offered even though it calls tools, because its answers are too weak; Apertus 1.5 replaces it ([#249](https://github.com/currentai-org/alpha/pull/249))
* **models:** Bielik keeps the server-run search and its other scaffolding, since on its own tool path it skipped search on current-events questions and answered from stale knowledge ([#250](https://github.com/currentai-org/alpha/pull/250))
* **security:** the storage backup image is pinned to a digest ([#213](https://github.com/currentai-org/alpha/pull/213))

## [0.3.0-preview.21](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.20...v0.3.0-preview.21) (2026-12-01)

No database migration. `deploy/update.sh` upgrades to this release from preview.12 or later, with or without the agent profile. A host that sets `PUBLIC_SEARCH_TRIGGER=heuristic` now gets the model classifier instead; nothing else changes.

### Bug Fixes

* **chat:** with no search strategy set, as on every self-host, a model without tool calling now has a short classifier call decide whether its turn searches, in any language, instead of an English word list that kept some current-events questions from searching at all. That is one more request to your provider on those turns with search on Auto; a model that calls tools still decides with its own `web_search` call ([#239](https://github.com/currentai-org/alpha/pull/239))
* **deploy:** the bundled SearXNG turns on Brave, Bing and Yahoo, since its default engines answer a cloud host's address with a CAPTCHA or "too many requests" and left every search empty ([#237](https://github.com/currentai-org/alpha/pull/237))

### Chores

* **e2b-host:** production's sandbox host is sized like develop's ([#235](https://github.com/currentai-org/alpha/pull/235))

## [0.3.0-preview.20](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.19...v0.3.0-preview.20) (2026-12-01)

No database migration and no setting to change. `deploy/update.sh` upgrades to this release from preview.12 or later, with or without the agent profile.

### Bug Fixes

* **chat:** Auto now sees a model your router serves under its own name for the same weights (the aliases in `config/served-as.json`), so a host serving Mistral Medium 3.5 as `mistralai/mistral-medium-3-5` gets Medium for everyday questions instead of a much weaker model; the picker, busy marks and X-ray match the same way, and the provider is sent the name your host serves ([#232](https://github.com/currentai-org/alpha/pull/232))
* **e2b-template:** the template build waits for the host's E2B API to answer its health check before building, so a fresh host no longer fails the build while the API is still starting ([#233](https://github.com/currentai-org/alpha/pull/233))

### Continuous Integration

* each version tag's image run now performs `update.sh`'s own cosign check on the new release, so a tag whose signature a self-host could not verify fails in CI instead of leaving hosts on the previous release ([#229](https://github.com/currentai-org/alpha/pull/229))

## [0.3.0-preview.19](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.18...v0.3.0-preview.19) (2026-12-01)

No database migration and no setting to change. `deploy/update.sh` upgrades to this release from preview.12 or later, with or without the agent profile.

### Bug Fixes

* **chat:** a reasoning model that spends its whole output cap reasoning now gets one more pass for the answer, so a searched question no longer ends in "No answer was produced"; SEA-LION v4 (Qwen) 32B gets 4,096 reasoning tokens ([#227](https://github.com/currentai-org/alpha/pull/227))
* **deploy:** `smoke.sh` prints the answer a reader sees with the reasoning set apart, and fails an answer that is only reasoning or only tool narration ([#225](https://github.com/currentai-org/alpha/pull/225), [#226](https://github.com/currentai-org/alpha/pull/226))
* **e2b-host:** host configuration re-applies every 30 minutes, and a re-run rebuilds the firewall chains in one transaction with no gap ([#228](https://github.com/currentai-org/alpha/pull/228))
* **aws-standup:** the trail bucket gets a random suffix, so a second stand-up in the same account no longer waits on a deleted bucket's name ([#222](https://github.com/currentai-org/alpha/pull/222))

### Continuous Integration

* a nightly check runs `deploy/smoke.sh` against every self-host listed in `deploy/features.json` and fails a host that is more than two hours behind the newest published release ([#223](https://github.com/currentai-org/alpha/pull/223), [#224](https://github.com/currentai-org/alpha/pull/224))

## [0.3.0-preview.18](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.17...v0.3.0-preview.18) (2026-12-01)

No database migration and no setting to change. `deploy/update.sh` upgrades to this release from preview.12 or later, with or without the agent profile.

This release's downloads can be checked: the GitHub release carries the source tarball and its SBOM, with checksums signed by the release workflow. `deploy/README.md` gives the commands.

### Bug Fixes

* **deps:** `cross-spawn` 7.1.2 (critical advisory GHSA-ghv9-86vm-4v8m) and `glob` 14.0.7 (GHSA-qxr8-q827-836c); the repository has no open dependency advisories ([#217](https://github.com/currentai-org/alpha/pull/217))
* **aws-standup:** the stand-up rehearsal waits out a real image bake and a dead login, never pages the AWS CLI at an operator's terminal, and closes the gaps a cold read of the packet found ([#200](https://github.com/currentai-org/alpha/pull/200), [#204](https://github.com/currentai-org/alpha/pull/204), [#207](https://github.com/currentai-org/alpha/pull/207))

### Features

* **aws-standup:** the rehearsal runs the packet's own commands and names step 6's key in step 7's config ([#202](https://github.com/currentai-org/alpha/pull/202), [#205](https://github.com/currentai-org/alpha/pull/205))

### Continuous Integration

* each GitHub release carries the source tarball, an SPDX SBOM, `SHA256SUMS` and a keyless cosign signature, which the release run verifies before publishing ([#215](https://github.com/currentai-org/alpha/pull/215))
* OpenSSF Scorecard grades the repository weekly and on every push to main, with a README badge ([#208](https://github.com/currentai-org/alpha/pull/208))
* the live suite runs against production and develop every four hours; the specs that sign nobody in no longer need a database ([#212](https://github.com/currentai-org/alpha/pull/212))

### Documentation

* `SECURITY.md` links the private report form and says when advisories go public ([#214](https://github.com/currentai-org/alpha/pull/214))
* the README's preset table is generated from `deploy/features.json` and checked in CI ([#206](https://github.com/currentai-org/alpha/pull/206))
* the operations parity table cites a green run for every split row ([#203](https://github.com/currentai-org/alpha/pull/203), [#216](https://github.com/currentai-org/alpha/pull/216))

## [0.3.0-preview.17](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.16...v0.3.0-preview.17) (2026-11-30)

No database migration and no setting to change. `deploy/update.sh` upgrades to this release from preview.12 or later, with or without the agent profile; this is the first release whose pull request had to prove that before it merged.

Uploaded documents: an answer now uses your document even when the question leaves out its subject, the change preview.15 promised.

### Bug Fixes

* **rag:** a hit from a document you uploaded skips the entity-scope guard, so a question that doesn't name the document's subject still gets it; the name-collision probe (`pnpm eval:rag-collision`) checks both that and that other organisations' questions still don't ground on your pages ([#191](https://github.com/currentai-org/alpha/pull/191))

### Continuous Integration

* every release pull request runs `deploy/update.sh` from the newest and the oldest supported release, with and without the agent profile, and must show the new version serving with your conversations intact ([#198](https://github.com/currentai-org/alpha/pull/198))

### Deployment

* `deploy/aws/standup/rehearse.sh` runs the AWS stand-up packet end to end in two empty accounts and tears it down ([#199](https://github.com/currentai-org/alpha/pull/199))

### Documentation

* preview.16's upgrade note: the script upgrade works from preview.15 ([#197](https://github.com/currentai-org/alpha/pull/197))

## [0.3.0-preview.16](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.15...v0.3.0-preview.16) (2026-11-30)

No database migration and no setting to change. If you run the agent profile, `deploy/update.sh` now upgrades your stack to this release: it checks out the new release's files before pulling, so the fix applies on the way up from preview.15 or earlier. Upgrading to preview.15 itself with the script rolls back on such a stack, so go straight to this one.

Uploaded documents: the change promised in preview.15 for questions that leave the document's subject out is not in this release. It waits on a test case that reproduces the miss.

### Bug Fixes

* **chat:** when the model writes its whole final answer inside its reasoning, the turn asks once more without tools, so the answer is shown instead of an empty reply. Tested by replay; first live counts come from the `answered` log ([#193](https://github.com/currentai-org/alpha/pull/193))
* **models:** a self-host with `MODEL_ALLOWLIST` unset offers every model its endpoint lists, as the compose files already default it, so a process started outside compose still builds its model list and the entity-scope guard runs ([#196](https://github.com/currentai-org/alpha/pull/196))
* **deploy:** an upgrade's pull skips the agent image the stack builds itself, so `update.sh` no longer rolls back every upgrade on a stack with the agent profile on ([#194](https://github.com/currentai-org/alpha/pull/194))

## [0.3.0-preview.15](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.14...v0.3.0-preview.15) (2026-11-30)

No database migration. If your model list offers Mistral Small, re-run `deploy/setup.sh` or set `TASK_MODEL` to it, so side calls (titles, whether to search, query spelling) stop running on Large 4. The bundled reranker file changes, and `docker compose up -d` after the pull fetches it.

Uploaded documents: an answer now uses your document when the question names the document's subject. A question that leaves the subject out can still miss it; the fix for that follows in the next preview.

### Bug Fixes

* **chat:** a native turn searches the operator's documents in its first round, beside the web search, so a self-host's answers use uploaded documents again ([#188](https://github.com/currentai-org/alpha/pull/188))
* **rag:** the entity-scope guard runs on its own small model on a gateway whose model ids carry a publisher prefix ([#189](https://github.com/currentai-org/alpha/pull/189))
* **deploy:** `setup.sh` sends side calls to Mistral Small when your list offers it ([#183](https://github.com/currentai-org/alpha/pull/183))
* **harness:** a gateway id with a publisher prefix reads the bare id's settings, so a large task Auto sends to Large 4 keeps its tools ([#186](https://github.com/currentai-org/alpha/pull/186))
* **chat:** a side call's reply has the model's think block removed, so a conversation is no longer titled with the start of its reasoning ([#180](https://github.com/currentai-org/alpha/pull/180))
* **selfhost:** the bundled reranker is the Q4_K_M file, so the document relevance check finishes in time on two cores ([#177](https://github.com/currentai-org/alpha/pull/177))
* **chat:** the finish log line says whether an answer's reasoning was left open by the provider's thinking stream or by text the model wrote, counts only ([#190](https://github.com/currentai-org/alpha/pull/190))

### Documentation

* the README starts from tasks, and self-hosting starts in `deploy/` ([#162](https://github.com/currentai-org/alpha/pull/162), [#181](https://github.com/currentai-org/alpha/pull/181))

## [0.3.0-preview.14](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.13...v0.3.0-preview.14) (2026-11-30)

One database migration, which web applies on start: a `background_tasks` table. `DAILY_CLEANUP_FIRST_RUN_DELAY_MS` is gone, since the worker runs the daily cleanup; delete it from `.env` if you set it. `deploy/compose.yaml` now starts the `worker` service too; `docker compose up -d` after the pull brings it up.

### Features

* **chat:** a long job runs in the background. The model offers `run_in_background`, the person confirms on a card, and the task runs on the worker as the conversation's next turn, through the same screens and tool loop, with no tab open. A notice above the composer shows it running, and Resume queues an interrupted one again. `WORKER_LONG_TASKS=off` keeps every task in the turn ([#167](https://github.com/currentai-org/alpha/pull/167), [#170](https://github.com/currentai-org/alpha/pull/170))
* **agent:** on the Docker sandbox, `AGENT_SANDBOX_EGRESS_HOSTS` lists the hosts a task's code may reach. Each conversation gets its own egress proxy that refuses and logs every other host and never dials a private address ([#168](https://github.com/currentai-org/alpha/pull/168))
* **deploy:** `deploy/compose.yaml` runs the worker, and web drops its in-process cleanup timer. `backup.sh` and `restore.sh` stop the worker too ([#169](https://github.com/currentai-org/alpha/pull/169))
* **deploy:** `setup.sh` asks which model ids to offer from a server of your own, and whether they call tools. On yes it writes `config/models.json` marking each one, so those models get the tool loop ([#173](https://github.com/currentai-org/alpha/pull/173), [#175](https://github.com/currentai-org/alpha/pull/175))
* **deploy:** each preset in `deploy/README.md` says what machine it fits and where one is running ([#172](https://github.com/currentai-org/alpha/pull/172))

### Bug Fixes

* **chat:** a self-host's Mistral models, and models an operator marks `supports_function_calling`, get their own tool loop: connected tools, the sandbox, long tasks and `calculate` ([#174](https://github.com/currentai-org/alpha/pull/174))

## [0.3.0-preview.13](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.12...v0.3.0-preview.13) (2026-11-30)

One database migration, which web applies on start: a `memory_notes` table. No setting to change. A new `worker` service starts with the stack from the same image; `docker compose up -d` after the pull brings it up.

### Features

* **chat:** memory notes. Under Settings → Memory, also in the account menu, a signed-in person writes notes that each answer reads when they fit the message, in any language. A note under the answer names the notes it used. The account export carries them as `memory-notes.json`, and the Memory page reads that file back in. On by default on a self-host ([#163](https://github.com/currentai-org/alpha/pull/163))
* **worker:** a background worker runs the daily cleanup of expired data and the minute probes from a job queue in the database, so they no longer depend on a hosting platform's cron. `selfhost/backup.sh` leaves the queue out, and the worker rebuilds it at start ([#164](https://github.com/currentai-org/alpha/pull/164))
* **chat:** the answer's tool loop runs on Pi's agent loop (`@earendil-works/pi-agent-core`, pinned) ([#161](https://github.com/currentai-org/alpha/pull/161))

### Bug Fixes

* **mcp:** a connector's confirmation card shows the whole call and scrolls, so a long write still gets a card; a call too long to show is refused with a request to make it in smaller parts ([#157](https://github.com/currentai-org/alpha/pull/157), [#158](https://github.com/currentai-org/alpha/pull/158))

## [0.3.0-preview.12](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.11...v0.3.0-preview.12) (2026-11-30)

No database migration and no setting to change. The agent image is now published as `ghcr.io/currentai-org/alpha-workspace`.

### Features

* **deploy:** `deploy/setup.sh` offers agent mode on your own Docker, with each task in a sandbox container. When you pick a safety screen, agent tasks are screened through it too ([#142](https://github.com/currentai-org/alpha/pull/142))
* **deploy:** presets (laptop-offline, box-provider, my-cloud) come from `deploy/features.json`, which also writes their table in `deploy/README.md` ([#147](https://github.com/currentai-org/alpha/pull/147))
* **deploy:** local read-aloud and dictation profiles that need no Hugging Face token, on amd64 and arm64, and a local document search profile ([#130](https://github.com/currentai-org/alpha/pull/130), [#132](https://github.com/currentai-org/alpha/pull/132), [#133](https://github.com/currentai-org/alpha/pull/133))
* **selfhost:** a host can move itself to each new signed release ([#151](https://github.com/currentai-org/alpha/pull/151))
* **storage-backup:** snapshots can be guarded against deletion with S3 Object Lock ([#126](https://github.com/currentai-org/alpha/pull/126))
* **release:** each release tag publishes a GitHub release with these notes, and the agent image is built for amd64 and arm64, attested and signed ([#143](https://github.com/currentai-org/alpha/pull/143), [#146](https://github.com/currentai-org/alpha/pull/146))

### Bug Fixes

* **agent-service:** on the Docker sandbox, a task whose model finished its turn no longer ends as failed ([#150](https://github.com/currentai-org/alpha/pull/150))
* **web:** on a machine with no internet, a searched turn cites the local Wikipedia archive again. Before, when DNS timed out instead of refusing, the archive search missed its deadline ([#152](https://github.com/currentai-org/alpha/pull/152))
* **deploy:** an existing installation keeps its stack and role names on rerun, and `selfhost.sh` gets a Docker Hub token it accepts ([#121](https://github.com/currentai-org/alpha/pull/121), [#141](https://github.com/currentai-org/alpha/pull/141))

## [0.3.0-preview.11](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.10...v0.3.0-preview.11) (2026-11-29)

No database migration and no setting to change.

### Bug Fixes

* **agent:** a failed agent task says what happened in plain words. When the model doesn't answer, chat reads "The model didn't answer, so this task stopped" and suggests trying again; a safety check holding back the result says so; the service's raw error moves to the reasoning panel and the log. The agent service's done frame carries the reason as a typed `failure` field ([#119](https://github.com/currentai-org/alpha/pull/119))
* **agent-service:** a deploy that routes only some model providers no longer stops on the placeholder values of the providers it doesn't use ([#117](https://github.com/currentai-org/alpha/pull/117))

## [0.3.0-preview.10](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.9...v0.3.0-preview.10) (2026-11-29)

No database migration. A local install that `deploy/setup.sh` wrote for the bundled CPU model should rerun it, or set `GENERATION_TIMEOUT_MS` and `SILENCE_TIMEOUT_MS` to 150000 in `.env`.

### Features

* **chat:** `/api/version` names the release, the commit and the edition (`hosted` or `selfhost`) the server runs, so `curl` tells you which build answers ([#87](https://github.com/currentai-org/alpha/pull/87))
* **deploy:** `setup.sh` asks what may leave the machine, which accounts you have and whether you will pay, reads the machine's CPUs and memory, and recommends where each piece of the install runs. `deploy/features.json` lists each choice's memory, cost and where a person's data goes. The presets `laptop-offline`, `box-provider` and `my-cloud` are saved answers ([#74](https://github.com/currentai-org/alpha/pull/74))
* **search:** `WIKIPEDIA_CHAIN` sets the order of the Kiwix archive and wikipedia.org. `kiwix,wikipedia` asks the archive first. `KIWIX_MODE` still works as an alias ([#85](https://github.com/currentai-org/alpha/pull/85))
* **storage-backup:** a nightly copy of stored files into an S3-compatible store whose credentials may only write snapshots, with a Terraform deploy for AWS ([#96](https://github.com/currentai-org/alpha/pull/96), [#103](https://github.com/currentai-org/alpha/pull/103))

### Bug Fixes

* **deploy:** a stack `setup.sh` writes for the bundled CPU model gives it 150 s before its first token. Before, it kept the hosted 45 s limit, and a first turn on 4 CPUs could end with "took too long to respond" ([#110](https://github.com/currentai-org/alpha/pull/110))
* **chat:** on a local CPU model, the conversation title is written after the answer. Before, the title call shared the model's cores with the answer and delayed its first token ([#112](https://github.com/currentai-org/alpha/pull/112))

## [0.3.0-preview.9](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.8...v0.3.0-preview.9) (2026-11-28)

No database migration. To move a local install to Qwen2.5 1.5B, set block A's model lines from the new `.env.example`. An `.env` from an earlier release keeps 0.5B.

### Features

* **deploy:** `deploy/setup.sh` starts a new install with your own model provider. It asks for Mistral, the Public AI Inference Utility or any OpenAI-compatible URL and key, generates the secrets, writes `.env`, and turns on SearXNG web search and cited sources. The README now leads with this path ([#70](https://github.com/currentai-org/alpha/pull/70))
* **selfhost:** a `kiwix` profile searches Wikipedia from a local ZIM archive. Each citation links the archived article, the public page it copies and the archive's date. `KIWIX_MODE=fallback`, the default, asks wikipedia.org first and uses the archive when that fails. `KIWIX_MODE=only` never asks wikipedia.org. Search still asks Wikinews, arXiv, OpenAlex and Hugging Face either way ([#68](https://github.com/currentai-org/alpha/pull/68), [#72](https://github.com/currentai-org/alpha/pull/72), [#75](https://github.com/currentai-org/alpha/pull/75))
* **search:** `SEARCH_LOCAL_ONLY=true` keeps every web search on the machine: search asks only the local Kiwix archive, and no other engine. The selfhost README has a table of what a search sends out in each mode ([#80](https://github.com/currentai-org/alpha/pull/80), [#76](https://github.com/currentai-org/alpha/pull/76))
* **deploy:** `deploy/aws/` runs Alpha on AWS from the published image on one instance, with RDS and S3 by default, or with your own database and file storage ([#79](https://github.com/currentai-org/alpha/pull/79))
* **selfhost:** `bundle.sh save` writes every image and model the chosen profiles need into one checked directory, and `bundle.sh load` installs from it on a machine with no internet ([#69](https://github.com/currentai-org/alpha/pull/69))
* **selfhost:** a new local install runs Qwen2.5 1.5B, with 0.5B for low-memory machines. On 2 CPUs and 8 GB, 1.5B answered all six test questions, where 0.5B got three wrong ([#67](https://github.com/currentai-org/alpha/pull/67))

### Bug Fixes

* **deploy:** the Mistral preset allows Mistral Small 4, which Mistral still lists ([#73](https://github.com/currentai-org/alpha/pull/73))
* **selfhost:** `KIWIX_BIND` publishes the archive on the network, so citation links work for everyone using a shared install. Before, they pointed at each reader's own machine ([#71](https://github.com/currentai-org/alpha/pull/71))
* **selfhost:** any local model served under its own `LOCAL_MODEL_ALIAS` gets the short CPU prompt and no second attempt. Before, only the 0.5B model did, and a 1.5B first turn ran out of time ([#65](https://github.com/currentai-org/alpha/pull/65))
* **selfhost:** the docs say a turn limit over 155 s counts as 155 s, and that 1.5B needs more than 2 CPUs for a reliable first turn ([#64](https://github.com/currentai-org/alpha/pull/64), [#63](https://github.com/currentai-org/alpha/pull/63))

## [0.3.0-preview.8](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.7...v0.3.0-preview.8) (2026-11-28)

This release adds a database migration (0049, the `ip_pepper` table). The release job snapshots the database before applying it.

### Features

* **selfhost:** a `rag` profile runs document RAG on its own embedder ([#52](https://github.com/currentai-org/alpha/pull/52))

### Bug Fixes

* **ci:** the self-host stack and the deploy stack boot and answer a guest turn on a native arm64 runner, and the `rag` profile starts TEI's arm64 embedder ([#55](https://github.com/currentai-org/alpha/pull/55))
* **selfhost:** a self-host whose `.env` has no `CONTRIBUTION_IP_PEPPER` gets its per-address caps: web generates a pepper once, keeps it in Postgres, shares it across web processes and logs a warning. The env var still wins, and a Vercel deployment without it refuses to start ([#54](https://github.com/currentai-org/alpha/pull/54))
* **selfhost:** `deploy/README.md` covers what a first-time reader of the preview.7 docs had to guess: one command that fills every secret, what the limit counts and its 429 body, how a `.env` change applies, and the HTTP calls behind a guest turn, Stop and reading a conversation back. Both install commands now generate `CONTRIBUTION_IP_PEPPER` ([#53](https://github.com/currentai-org/alpha/pull/53))
* **ci:** the README replay runs a command continued with a trailing backslash as one command ([#53](https://github.com/currentai-org/alpha/pull/53))
* **deploy:** a database snapshot that comes back with no branch id stops the release before it migrates, and the snapshot's branch id is printed to the deploy log ([#56](https://github.com/currentai-org/alpha/pull/56))

## [0.3.0-preview.7](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.6...v0.3.0-preview.7) (2026-11-28)

### Bug Fixes

* **chat:** Stop ends the stream without waiting for the conversation title ([#48](https://github.com/currentai-org/alpha/pull/48))
* **selfhost:** the docs and the image stack match what a self-hoster needs: every pin names the release, `deploy/compose.yaml` passes `RATE_LIMIT`, `RATE_LIMIT_IP_MULTIPLIER` and `PG_POOL_MAX`, and `deploy/README.md` says how to run two web processes and what a send past the limit gets ([#49](https://github.com/currentai-org/alpha/pull/49))
* **agent:** the agent service takes pypdf 7.1.1, which limits inline image size ([#45](https://github.com/currentai-org/alpha/pull/45))
* **ci:** the deploy smoke runs the newest published image while a release is being cut, whose own image is built after its tag ([#51](https://github.com/currentai-org/alpha/pull/51))

## [0.3.0-preview.6](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.5...v0.3.0-preview.6) (2026-11-28)

### Bug Fixes

* **chat:** the per-conversation limit refuses the 21st message in a minute, as configured: the limiter counts after its own insert lands. This fixes the known issue in 0.3.0-preview.5 ([#43](https://github.com/currentai-org/alpha/pull/43))
* **deploy:** the smoke no longer blames a build when the site host behind the legal-page links is down. A link that fails on both the new and the serving build is an outage, verdict 2, and the domain stays put ([#44](https://github.com/currentai-org/alpha/pull/44))
* **deploy:** a deliberate-break run writes its alert to the run summary and posts nothing ([#46](https://github.com/currentai-org/alpha/pull/46))

## [0.3.0-preview.5](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.4...v0.3.0-preview.5) (2026-11-28)

Known issue: on hosted Postgres the 21st message in a minute can still get through; the 22nd is refused.
Fixed in 0.3.0-preview.6.

### Bug Fixes

* **chat:** the per-session message limit applies again: 20 messages a minute per conversation, and 4,000 a minute from one network address, so a room behind one NAT stays usable. A refusal names the limit it hit, and the self-host README says how to lower the per-address ceiling on a public instance ([#40](https://github.com/currentai-org/alpha/pull/40))

### Features

* **deploy:** two web processes behind one port act as one: a guest session, the per-minute limit and Stop work across them, and a one-shot migrate service removes a boot-time migration race. Two processes take the compose stack from about 150 to about 300 streamed-answer users on 4 vCPU (`deploy/SIZING.md`) ([#38](https://github.com/currentai-org/alpha/pull/38))

## [0.3.0-preview.4](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.3...v0.3.0-preview.4) (2026-11-28)

### Bug Fixes

* **web:** a production build from a release tag serves the picker's default model again, and the deploy smoke fails a build whose default model differs from the picker ([#39](https://github.com/currentai-org/alpha/pull/39))
* **web:** one request builder applies model quirks to every side call ([#37](https://github.com/currentai-org/alpha/pull/37))
* **web:** the image's base images move to their current digests ([#35](https://github.com/currentai-org/alpha/pull/35))
* **docs:** runbook fixes from running the production gate proof ([#33](https://github.com/currentai-org/alpha/pull/33))

### Features

* **deploy:** load, soak and sizing for the compose stack: one web process bends at about 150 streamed-answer users on 4 vCPU (`deploy/SIZING.md`) ([#18](https://github.com/currentai-org/alpha/pull/18))

## [0.3.0-preview.3](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.2...v0.3.0-preview.3) (2026-11-28)

### Bug Fixes

* **deploy:** deploy smokes send a real turn, judged against the build the host serves ([#22](https://github.com/currentai-org/alpha/pull/22))
* **release:** the pinned image is the newest release, and release-please bumps it ([#26](https://github.com/currentai-org/alpha/pull/26))
* **web:** a dead model provider leaves the pages up, and chat says the model is unavailable ([#28](https://github.com/currentai-org/alpha/pull/28))
* **alerts:** an alert names the host it came from ([#32](https://github.com/currentai-org/alpha/pull/32))

### Features

* **agent:** agent turns use the owner's own Google connector, read-only, through the gateway ([#20](https://github.com/currentai-org/alpha/pull/20))
* **selfhost:** the README's quick start runs as written, and CI replays it ([#23](https://github.com/currentai-org/alpha/pull/23))
* **docs:** a runbook for operating the hosted install, including production alerts on a closed safety screen ([#29](https://github.com/currentai-org/alpha/pull/29)), ([#31](https://github.com/currentai-org/alpha/pull/31))
* **docs:** a root changelog with both releases, and security fixes made here ([#30](https://github.com/currentai-org/alpha/pull/30))
* **ci:** the preview check that passed without running is gone, and the merge bar is written down ([#24](https://github.com/currentai-org/alpha/pull/24))

## [0.3.0-preview.2](https://github.com/currentai-org/alpha/compare/v0.3.0-preview.1...v0.3.0-preview.2) (2026-11-28)

### Bug Fixes

* **deploy:** the compose stack runs the self-host edition ([#19](https://github.com/currentai-org/alpha/pull/19))

### Features

* **web:** a person's own MCP server can sign in with OAuth instead of a static token ([#14](https://github.com/currentai-org/alpha/pull/14))

## [0.3.0-preview.1](https://github.com/currentai-org/alpha/commits/v0.3.0-preview.1) (2026-11-28)

Known issue: started from `deploy/compose.yaml`, this release declines every chat turn, because that file does
not set the self-host edition. Use 0.3.0-preview.2 or later, or start from `selfhost/compose.yaml`.

### Bug Fixes

* **web:** restore the Vercel build script, so a deploy migrates the database ([#16](https://github.com/currentai-org/alpha/pull/16))
* the web image leaves out the backup job's test fixtures ([#4](https://github.com/currentai-org/alpha/pull/4))
* the chat-host site-page check follows the installation's deployment file ([#5](https://github.com/currentai-org/alpha/pull/5))
* Large 4 reads its own 524k context, not the 32k floor, when its lane renames it ([#6](https://github.com/currentai-org/alpha/pull/6))

### Features

* while a search runs, the live log shows each web search by number, then its source count ([#8](https://github.com/currentai-org/alpha/pull/8))
* an answer's Second opinion button starts the panel, not just X-ray ([#7](https://github.com/currentai-org/alpha/pull/7))
* **ci:** main deploys to the develop host, and a release tag deploys production ([#15](https://github.com/currentai-org/alpha/pull/15))
