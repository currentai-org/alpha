# Releases

`<YYYY.MM>.yaml` says exactly what to download for each block. The code version is
`web/src/lib/kitchenSink/release.ts`; change both together. [2027.01](2027.01.yaml) is a draft.

| Field                     | What it holds                                                                  |
| ------------------------- | ------------------------------------------------------------------------------ |
| `release`, `status`       | The file's name, and `draft` or `released`                                     |
| `download_bytes`          | The download size of each profile, per platform                                |
| `blocks.<id>.version`     | The upstream version                                                           |
| `blocks.<id>.license`     | The licence, and the date a person read it (`checked`). Must match the manifest |
| `blocks.<id>.images`      | Each container image by digest, with its compressed size per platform          |
| `blocks.<id>.files`       | Each model or data file by address, sha256 and size                            |
| `blocks.<id>.unknown`     | What the block also downloads that the release cannot name yet                 |

An image or file carries its own `license` when it is not the block's: the sandbox block uses someone
else's socket proxy, for example.

## Drafts

A draft may leave out a digest, a hash, a size or a licence date. Leave it out; never guess.
`checkRelease` lists everything left out and refuses the release until the list is empty. It also refuses
a release that lacks a block the profile deploys (dark blocks count), or whose total is not the sum of
its parts.

An image two blocks share is counted once, and both must give it the same size. The images the base stack
always runs are not blocks, so they are not in the file or its total: Alpha's own, Postgres, and the
watcher that restarts unhealthy services (deunhealth). A machine with no internet needs those too.
