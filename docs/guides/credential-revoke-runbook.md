# Revoking and rotating a leaked credential

What to do when a secret that reaches user data may have leaked. Revoke first and rotate second:
revoking stops the attacker in seconds, while rotating brings the product back and takes a deploy.
Storage is down between the two, and that is the right trade when files are at stake.

Every step below is a human step today. The alerts that should start one post to the alerts channel
through `recordRateLimitTrip` (`web/src/lib/chat/server/alerting.ts`); nothing revokes on its own.

## Before you start

- **Config changes do not reach a running build.** A new value in the deployment's secret store
  reaches the host's environment, but a running deployment keeps the value it booted with until the
  next deploy. Revocation at the issuer
  (Hugging Face, Neon) takes effect at once; a rotated value takes effect only after a redeploy.
- **Change the value where the deployment reads it,** and keep preview and production values apart.
  On a self-hosted install that is `deploy/.env`; restart the stack after.
- **Hosted redeploys go through `.github/workflows/deploy.yml`** ([operating-alpha.md](../operating-alpha.md),
  "How a deploy reaches a host"), which smokes the rebuild before it takes the domain.
- Write each step's time down as you go, for the timeline afterwards.

## The credentials, most urgent first

### `HF_BUCKETS_TOKEN`: every stored file, read and delete

Every person's files sit behind this single token. Inside the app, `assertOwnership`
(`web/src/lib/chat/server/storage/custodialStorage.ts`) keeps each person to their own folder; a
holder calling Hugging Face directly never passes through it. The bucket keeps no versions, so a
file deleted through the token cannot be recovered from the bucket.

1. **Revoke.** Anyone holding the token can do this, with no rights over the owning account. Put
   the value in `LEAKED` (from the secret store, not pasted into shell history), then
   `curl -sS -X POST https://huggingface.co/api/credentials/revoke -H 'Content-Type: application/json' -d "{\"credentials\":[\"$LEAKED\"]}"`.
   It answers 202 whether or not the token was valid, so the answer proves nothing. The bucket
   owner can instead delete the token from the Access Tokens tab of their Hugging Face settings.
2. **Verify.** `curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $LEAKED" https://huggingface.co/api/whoami-v2`
   must print `401`. The account owner also gets an email.
3. **Rotate.** Mint a fine-grained token on the bucket owner's account, scoped to that one bucket
   (preview has its own bucket and token). Set it for the same deployment, then redeploy.
4. **Check.** Open Storage in settings on the redeployed site and list a folder. Until step 3
   lands, storage routes fail with a 401 from Hugging Face and the rest of chat keeps working.

### `DATABASE_URL`: every conversation and account

The Neon connection string reads and writes the whole app database. Reset the role's password in
the Neon console (that kills the old string at once), set the new string, and redeploy.
Chat is down between reset and redeploy.

### `BETTER_AUTH_SECRET`: signing in as anyone

It signs sessions (`web/src/lib/chat/server/betterAuth.ts`), so a holder can mint a session for any
account and reach that person's files and conversations through the app. There is no issuer to
revoke at: generate a new value (`openssl rand -hex 32`), set it, redeploy. Every person is signed
out.

### `ADMIN_TOKEN`: admin sessions

It keys the admin proof cookie (`web/src/lib/chat/server/adminToken.ts`). Replacing it invalidates
every outstanding admin proof. Replace and redeploy.

### `AGENT_SERVICE_TOKEN` and the sandbox service's `WEBUI_SECRET_KEY`

The chat app sends one static JWT to the sandbox service for every visitor
(`web/src/lib/chat/server/agentService.ts`). The service validates it with `WEBUI_SECRET_KEY` and, by
default, no expiry, so the leaked token stays valid until that key changes. Set a new
`WEBUI_SECRET_KEY` on the sandbox service, mint a new token signed with it (the command is in
`deploy/charts/alpha/README.md`), set that as `AGENT_SERVICE_TOKEN`, and redeploy chat and the worker.
The conversation sandbox and long tasks are down in between, since the worker reaches the sandbox
service with the same token (`web/scripts/lib/agentToken.mjs`). This reaches sandbox workdirs and
their history, not the storage bucket.

## After

Post the timeline in the incident thread: the time the
signal fired, the time of each revoke, and the time each credential came back. If a file may have
been deleted, the nightly copy (`storage-backup/`) is the only way back, once it runs.
