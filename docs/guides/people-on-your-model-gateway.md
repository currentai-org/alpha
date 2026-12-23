# People on your model gateway: each call on the person's own sign-in

By default Alpha calls the model gateway (`OPENAI_BASE_URL`) with one key, `OPENAI_API_KEY`. The gateway then
sees one caller, so it cannot apply one person's spending limit, model list or access.

With `MODEL_GATEWAY_USES_SIGN_IN=true`, Alpha sends the signed-in person's own access token from your
organisation's sign-in instead. It is a standard OpenID Connect access token in a standard
`Authorization: Bearer` header, so any gateway that can verify your provider's tokens will do.

## What changes when it is on

- **Every call to the gateway's address carries the person's token**: answers, titles, chat summaries, the
  search checks before an answer, image captions and anything else sent to that address. The switch is made where
  requests leave (`server/upstreamFetch.ts`), so a new feature is covered without doing anything.
- **`OPENAI_API_KEY` is never sent to the gateway.** It may be left unset.
- **The token is renewed before it expires.** If your provider refuses, the person is asked to sign in again and
  nothing is sent. Their unsent text is kept. There is no fallback to the shared key.
- **Each person has their own model list**, read from the gateway's `/models` with their token. An open page
  checks every 30 seconds, so a model added or withdrawn shows within about that, with no restart.
  `MODEL_ALLOWLIST` still narrows the list.
- **Someone you disable stops**, in a window already open, once Alpha cannot renew their token. That takes at
  most your provider's access token lifetime, or less if the gateway drops their access sooner. The gateway
  itself may accept the token for longer: see [When you disable someone](#when-you-disable-someone).
- **Guests cannot chat**, and neither can someone who signed in another way (an email and password, say),
  because they have no token from your provider.
- `MODEL_GATEWAY_SENDS_USER` is ignored: the token already says who is calling.

## Set it up

1. **Organisation sign-in must work first**: `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`. Alpha
   will not start with this setting on without them.
2. **Make the access token name your gateway as its audience.** In Keycloak, add an *Audience* mapper to Alpha's
   client: *Included Custom Audience* is the gateway's public URL, added to the access token only.
3. **Keep access tokens short**, a minute or so. The shorter they are, the sooner a disabled person stops. Alpha
   renews a token with less than 15 seconds left, and works with refresh tokens that can be used once. A
   lifetime of 15 seconds or less would renew on every call.
4. **Tell the gateway to accept those tokens**, and which person each one is. It needs the issuer, the audience
   from step 2 and the token's subject (`sub`), which is the person's id at your provider. On Otari that is
   `OTARI_FEDERATION_ISSUERS`, `OTARI_FEDERATION_AUDIENCES`, and for each person a key of their own with one
   federation rule of issuer, audience and subject. Otari accepts only `https` issuers, and trusts only the
   certificate authorities bundled with it, so a private one must be added to its bundle.
5. **Set `MODEL_GATEWAY_USES_SIGN_IN=true`** and restart. `OPENAI_BASE_URL` must be `https`, or a host on the same
   machine or private network: Alpha will not send tokens across the internet in cleartext.

People already signed in keep working if your provider gave Alpha a refresh token. The rest are asked to sign in
again.

## When you disable someone

Disabling a person at your provider stops new tokens. It does not cancel the one they already have, so two
limits apply:

- **In Alpha**, they stop within one token lifetime. Alpha does not send a token that has expired.
- **At the gateway**, a copy of the token used outside Alpha can work for longer, because gateways usually allow
  for clocks that disagree. Otari accepts a token for 60 seconds after it expires, and has no setting to change
  that. With 50-second tokens, the worst case from expiry alone is about 110 seconds.

**To stop them sooner, remove their access at the gateway as well.** On Otari, delete their federation rule. Otari
looks the rule up on every call, so their next one is refused even if the token is still good. The wait is then
however long your setup takes to notice the change and delete the rule: 36 to 59 seconds in one test that did it
automatically.

An answer already being written when they are disabled is not cut off.

## What people see

| What happened | What Alpha says |
| --- | --- |
| Their sign-in ended, or they were disabled | "Your sign-in has ended. Sign in again to keep chatting." with a button |
| The provider could not be reached to renew it | "Your sign-in couldn't be renewed. Try again in a moment, or sign in again." |
| The gateway has no access for them yet, or removed it | "Your organisation isn't letting this account use its models right now." and what to do |
| They are over their spending limit | The spending limit message, under their question |
| The gateway lists no model for them | "Your organisation hasn't given this account any models." |
| The model they chose was withdrawn | "This model isn't available to you any more. Pick another one and send again." |

## Work that no person asked for

These have no token to send, so with the setting on they make no gateway call.

| Job | With the setting on |
| --- | --- |
| Reading the model list at startup, checking it serves the models you named, and reading it again when a flag changes | Skipped. Each person's list is read when they use Alpha |
| Keeping the model warm | Skipped |
| Warming an embedding model served by the gateway | Skipped. One on its own host is still warmed |
| The deploy stack's check of `OPENAI_API_KEY` before it starts | Skipped |
| The gateway spend figures in Alpha's admin | Empty. Each person's spend is on their account at the gateway |

A **long task** left running in the background is someone's. It uses its owner's stored sign-in, renewed the same
way, and stops with the sign-in message once that has ended.

**Services with an address of their own** keep their own keys: speech, transcription, web search, the safety
screen, an embedding host, and a second-opinion model on another host. They are outside the gateway, so its
limits do not apply to them. Point one at the gateway's address and it uses the person's token too.
