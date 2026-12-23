# Alpha for the desktop

Alpha as an app one person installs and opens. There is no account, terminal, Docker or separate database.
Chats, files and settings stay on the computer, in what Alpha calls a **personal space**.

## What is in the installer

| Part | What it is |
| --- | --- |
| The shell, `src-tauri/` | A small [Tauri 2](https://tauri.app) program: the window, the keychain, and starting and stopping the server |
| Node | The version in `scripts/bundle.mjs`, from nodejs.org, checked against its published checksum |
| The server | `web/`'s ordinary production build, with the launcher in `server/` |
| The database | Postgres compiled to WebAssembly ([PGlite](https://pglite.dev)), inside the server's process |

Tauri draws with the webview the system already has, so the installer does not carry a browser. It cannot
run Alpha's server itself, which is why Node is bundled. PGlite takes the same SQL and migrations as the
hosted database, so there is no second storage layer to keep in step.

```
shell ──(pipes)── launcher: server/main.mjs ── Alpha's server ── PGlite
  └── window ──(http://127.0.0.1:<port>, with the window's cookie)──┘
```

## Building it

On the system you are building for, with [Tauri's prerequisites](https://tauri.app/start/prerequisites/):

```sh
pnpm install --frozen-lockfile                 # in the repository's root
cd desktop && pnpm install --frozen-lockfile
pnpm build                                     # installers land in src-tauri/target/release/bundle/
```

`pnpm bundle` gathers the server and Node alone, and `pnpm bundle --keep-web-build` reuses `web/build`.
`pnpm smoke` then walks a first launch without a window; `pnpm test` runs the launcher's tests and
`cargo test` in `src-tauri/` the shell's. `node scripts/stub-model.mjs` serves a stand-in model to try the
app with. `.github/workflows/desktop.yml` does all of it on Linux, macOS and Windows. On macOS and Windows it
then installs the app and uses its real window (`scripts/walk.mjs`). A pull request's run keeps the installers
as artifacts; a branch push keeps only screenshots. Nothing publishes them.

`desktop/` has its own lockfile and is not in the pnpm workspace; `pnpm-workspace.yaml` here says why.

## Choosing a model

Alpha answers with a model, and the installer has no model and no key in it. A key inside a download is
public, so there will never be one. The first page asks the person to choose:

- **On this computer**, through [Ollama](https://ollama.com), a separate free app. If Ollama has no model yet,
  the page downloads a small one (about 1 GB). Answers never leave the computer.
- **A model service**, with the person's own key: Mistral, Hugging Face, or any OpenAI-compatible address.
  The key is tried on one real message before it is saved.

## Where things are kept

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Data | `~/Library/Application Support/org.aipotluck.alpha/data` | `%LOCALAPPDATA%\org.aipotluck.alpha\data` | `~/.local/share/org.aipotluck.alpha/data` |
| Log | `~/Library/Logs/org.aipotluck.alpha` | `%LOCALAPPDATA%\org.aipotluck.alpha\logs` | `~/.local/share/org.aipotluck.alpha/logs` |

The model key goes in the system's keychain. On a computer without a working one it is kept in memory only, and
the page says it will be asked for again. The install's own secret, which seals credentials saved in
Alpha, also goes in the keychain, or without one in a file only the person can read. The database itself is
not encrypted: it is as private as the person's other files.

To back up, quit Alpha and copy the data folder. The keychain entry does not travel with it.

**PGlite's Postgres version.** A new Postgres major cannot read an old one's files. `package.json` pins PGlite
exactly; moving to a release on a new major needs an export and import step first, or people lose their chats.

## How it is protected

- The server listens on `127.0.0.1` only, and the database on nothing: it is reached inside the process.
- Every other program and web page on the computer can reach `127.0.0.1` too, so `server/gate.mjs` answers only
  the window. The shell hands the window a one-time code, which it trades for an `HttpOnly`, `SameSite=Strict`
  cookie. A request without it, under another host name, or from another origin is refused.
- Secrets travel over the child's own pipe, never in arguments or the environment.
- The shell defines no commands and grants no capabilities, so no page can call into it. The window shows Alpha's
  own server and nothing else; other links open in the browser.
- The server gets a fresh environment, so a `DATABASE_URL` or API key the person set for other work stays out.

Another program running as the same person can read that person's files. Nothing here changes that.

### Why a hosted Alpha cannot end up in this mode

No environment variable turns it on. `web/src/lib/chat/server/localRuntime.ts` needs all three of:

1. a build made for the desktop, which `web/vite.defines.ts` refuses to make beside `DEPLOY_ENV`, `VERCEL` or
   `VERCEL_ENV`. In every other build the check is the constant `false`;
2. an object the launcher puts in the server's own process, which nothing else does;
3. no sign that the process is a deployment. If there is one, every request fails.

`localRuntime.spec.ts` and `web/src/routes/chat/setup/setup.spec.ts` hold these.

## Signing

The installers are not signed, so the systems warn the first time: on macOS, open **System Settings → Privacy &
Security** and choose **Open Anyway**; on Windows, choose **More info → Run anyway**. To publish them:

- **macOS** needs an Apple Developer account. In CI, import a *Developer ID Application* certificate
  and set `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD` and `APPLE_SIGNING_IDENTITY`, which replaces the
  ad-hoc `signingIdentity` in `tauri.conf.json`. Notarisation needs `APPLE_API_ISSUER`, `APPLE_API_KEY` and
  `APPLE_API_KEY_PATH`. Apple also checks compiled files among the resources, so sign each file that `pnpm
  bundle` lists under "Compiled for this system" with `codesign --options runtime --timestamp` before `tauri build`.
- **Windows** needs a code-signing certificate or Azure Trusted Signing, through `bundle.windows.signCommand`.
- **Linux** needs nothing for a direct download. An apt repository would sign its own index.

Tauri's guides: [macOS](https://tauri.app/distribute/sign/macos/), [Windows](https://tauri.app/distribute/sign/windows/).
Read the certificates from a protected CI environment that pull requests cannot reach.

## Left for later

- **Joining an organisation.** The owner of a personal space is a real row in `users` with a random id, not a
  guest and not a login everyone shares. An organisation can be added beside it without moving anything.
- **Agents on this computer** (Agent Client Protocol). The launcher would start them: it already runs as the
  person, outside the page, and holds the pipe to the shell, which could show a native prompt before one
  starts. The page should ask Alpha's server, never the shell.
- **Updates.** There is no updater. A new installer replaces the app and keeps the data folder.
