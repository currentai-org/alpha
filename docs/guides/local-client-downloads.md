# Local client downloads on Settings, Local inference

The **App** tabs of the "Add a managed server" card link the desktop app's installers. They always point
at the newest full release of the desktop app's own repository (the GUI repository, named by `GUI_LATEST`
in the page below), so a new GUI release needs no change, commit or deploy here.

## How it works

Each link is

```
<GUI repository URL>/releases/latest/download/<GUI repository name>_<target>.<ext>
```

GitHub redirects `releases/latest/download/<name>` to the file of that name in whichever release is marked
**Latest**, never a draft or a prerelease. Every GUI release carries each installer twice, under its
versioned name (`..._0.2.0_linux-x64.deb`) and under a fixed name (`..._linux-x64.deb`), and this page
links the fixed names.

The links live in `DOWNLOADS`, in `web/src/routes/chat/settings/(nav)/local-inference/+page.svelte` (built
with `guiFile("<target>.<ext>")`). `local-inference-tab.svelte.test.ts` in the same folder checks that each
platform links exactly its files:

| Platform | Fixed names |
| --- | --- |
| Linux | `linux-x64.deb`, `linux-x64.AppImage`, `linux-arm64.deb`, `linux-arm64.AppImage` |
| macOS | `macos-arm64.dmg`, `macos-arm64.app.zip`, `macos-x64.dmg`, `macos-x64.app.zip` |
| Windows | `windows-x64.setup.exe` |

The **Command line** tabs are not part of this. They run the CLI's one-line installers from the `main`
branch of the command-line client's repository (`LOCAL_CLIENT_RAW` in the same page: `install.sh` for Linux
and macOS, `install.ps1` for Windows), which are always current.

## The contract

The fixed names are owned by the GUI repository, in `.github/latest-download-names.txt` there. That
repository holds them to what it builds, does not draft a release with a name missing, and runs a
`latest-links` workflow on publish that follows every link and goes red unless each reaches the new
release. Its `docs/RELEASING.md`, "Fixed latest download links", is the full procedure.

This page may link only names on that list. A suffix that is not on it returns 404 for every visitor.

## If a download button 404s or serves an old version

That is a GUI-repository release problem, not a web one: nothing here changes between releases. Check the
GUI repository's latest `latest-links` run (Actions, `latest-links`). Its log names each bad link and the
fix, which is one of:

- the wrong release is marked Latest: mark the right one as Latest on the GitHub release page;
- the release lacks fixed-name copies: upload them (`RELEASING.md` gives the commands).

## Changing which downloads are offered

The GUI repository changes first, so a link here never points at a file no release has:

- **Add a download** (a new target or format): the GUI repository adds it to its build and to
  `latest-download-names.txt`, publishes a release with it, and its `latest-links` run is green. Then add
  a `guiFile("<target>.<ext>")` entry to `DOWNLOADS` here and the matching row in the test.
- **Remove a download**: remove it here first and deploy, then the GUI repository drops it from its build
  and list.
- **Rename**: add the new name as above, switch this page over, then drop the old one.

If a change starts on this side, open the pull request in the GUI repository first: the list is the
contract both sides follow.
