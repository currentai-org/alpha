# Download it pre-built

Get a tested set of blocks, images and models included, without building any of it. This is the first
working part of the [download spec](../spec/download.md).

```sh
cd web && pnpm install --frozen-lockfile && cd ..    # once, for pull
kitchen-sink/download/run.sh pull local-inference-demo --dry-run
kitchen-sink/download/run.sh pull local-inference-demo --allow-draft ./bundle
```

Then copy `bundle` to the machine that will run it, online or not. That machine needs only Docker:

```sh
bash bundle/load.sh
```

## pull

`pull` takes a profile and a [release file](../releases/README.md), each a name or a path to your own.
It fetches every block the profile marks `on`, `default` or `dark`, straight from each upstream: images by
digest, model and data files by hash.

- **Dry run.** `--dry-run` lists each item with its size and licence, and downloads nothing.
- **Wrong hash.** Nothing gets its final name before its hash matches. A wrong one is deleted, and `pull` stops.
- **Stopped halfway.** Run the same command again. It checks what is there and fetches only the rest, from
  the byte where it broke off.
- **Another machine's platform.** `--platform linux/arm64` on an amd64 machine works: `pull` talks to the
  registries itself and needs no Docker.

A release with gaps is refused. Today's only release, 2027.01, is a draft with gaps, so it needs
`--allow-draft`: that downloads everything with a hash, leaves out the rest and names it. A file with no
hash is never downloaded.

## load

`load.sh` checks every hash in the bundle, then hands the images to Docker. If one does not match, or
`pull` never finished, it stops before it touches Docker.

`docker load` restores tags, not digests, so each image is tagged `bundle-` and the first 16 digits of its
digest, as `selfhost/bundle.sh` does. `IMAGES` in the bundle lists the tags.

## Not done yet

- **Starting the stack.** `load.sh` leaves model files in `files/<block>/`. Nothing yet puts them where the
  compose services look, or points those services at the loaded tags.
- **The base stack.** Alpha's own image, Postgres and deunhealth are not blocks, so no release lists them
  and the bundle does not hold them.
- **Signing.** The hashes catch damage, not someone who changes both a file and `SHA256SUMS`.
- **Licence texts and a bill of materials.** The release file holds licence names only. Read each licence
  before you pass a bundle on to anyone.
