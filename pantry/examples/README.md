# Example submissions

Made up, to show the listing check working. Nothing here is a real project, and nothing in this folder is
listed: the Pantry reads blocks only from `blocks/`.

| File                         | Result                                          |
| ---------------------------- | ----------------------------------------------- |
| `model.example-parrot.yaml`  | Passes. Copy it to start a submission           |
| `tools.example-refused.yaml` | Fails, with at least one problem in every check |

```sh
cd web && npx vite-node src/lib/pantry/listing-cli.ts ../pantry/examples/model.example-parrot.yaml
```

The check runs the parts of the [listing checks](../spec/adapter-spec.md#listing-checks) that need no network.
It never runs, fetches or opens anything a submission names. Exit code 0 is a pass, 1 a refusal, 2 wrong usage.

**A pass is not an approval.** Each report ends with what was not checked, such as the upstream licence file,
known vulnerabilities, how the block behaves, and who owns it.

## What a submission adds

A submission is a [block manifest](../spec/flag-schema.md#block-manifest) with three more fields:

- `maintainer`: a name and a public https page.
- `images`: every container image, pinned as `name@sha256:<digest>`. At least one.
- `weights`: every weights file, with its https address, SHA-256 hash and licence. GGUF or safetensors only.
  Write `[]` if there are none; a `model` block needs at least one.

Listing is not open yet. This check is a tool for trying the rules.
