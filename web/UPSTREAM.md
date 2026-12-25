# Upstream: huggingface/chat-ui

`web/src/lib/chat` and `web/src/routes/chat` were forked at upstream commit
[`caaf9071`](https://github.com/huggingface/chat-ui/commit/caaf90712ce966f45c0ad171f17f0b619861b0c3)
(2026-06-17). Upstream changes through
[`f0e7d24d`](https://github.com/huggingface/chat-ui/commit/f0e7d24dfa16c3ac88cf27212869548e249194ea)
(2026-10-01) have been reviewed and ported by hand where they fit. Security changes have been reviewed
through [`9ade48c3`](https://github.com/huggingface/chat-ui/commit/9ade48c31be67fe65e209ddfe8fa7e49ebc84620) (2026-12-22).

Files derived from chat-ui stay under its Apache-2.0 licence (`web/LICENSE.chat-ui`).

## What changed

Much of what came from upstream has since been rewritten:

- Persistence is Postgres (Drizzle, `web/drizzle/`) instead of MongoDB.
- The OpenAI-compatible endpoint (`web/src/lib/chat/server/endpoints/`) and the conversation route
  (`web/src/routes/chat/conversation/[id]/+server.ts`) carry provenance, web-search grounding, the
  safety screen and agent mode.
- Model choice per message (Auto) lives in `web/src/lib/chat/routing/`.
- The UI is built on the Alpha design system in `packages/alpha-ds/`.
- Sign-in uses Better Auth.

Because so much has diverged, upstream commits are ported individually rather than merged.

## Upstream security changes since 2026-10-01

| Upstream commit                                                                                      | Change                                                | Here                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`df93aa25`](https://github.com/huggingface/chat-ui/commit/df93aa2574c561d9431570e181379692d490d38e) | Encode route params in server-side fetch URLs (#2814) | Ported. A segment that is empty, `.` or `..` is also refused with a 404. Its cookie rule for fetches that leave the base path is not ported: the chat is served at the root, where that rule does nothing. |
| [`a73594ee`](https://github.com/huggingface/chat-ui/commit/a73594ee7b28ec0df6e870605429d3a58e04d407) | Block HEIF and AVIF decoding, sharp 0.35.5 (#2773)    | Ported in the image processor, by the file's own bytes. sharp was already at 0.35.5. The block is not process-wide because document uploads accept AVIF.                                                   |
| [`ee96b400`](https://github.com/huggingface/chat-ui/commit/ee96b4005c5ba2df3d654e9ff9d062c5adc19e29) | Block SVG decoding (#2673)                            | Already in place in the image processor.                                                                                                                                                                   |
| [`f7d31e81`](https://github.com/huggingface/chat-ui/commit/f7d31e81c6e36796a8b6ef3512d0fdb74c32c3f2) | vite update (#2779)                                   | Already on a patched version.                                                                                                                                                                              |
| [`44c9f174`](https://github.com/huggingface/chat-ui/commit/44c9f174d46e0204aadfc887d3433a108e0f47f2) | Require sign-in for fetch-url (#2806)                 | Skipped. Guests may use the route here; it has its own session check, rate limits and address guard.                                                                                                       |
| [`9e5cee27`](https://github.com/huggingface/chat-ui/commit/9e5cee27b1606785f4376d658c75d1657d959e3a) | Private caching for fetch-url (#2807)                 | Already in place: the route answers `private, no-store`.                                                                                                                                                   |
| [`7077391c`](https://github.com/huggingface/chat-ui/commit/7077391c42b156bd499898ceef9a5dc9c81c1805) | Hugging Face bearer-token sessions (#2754)            | Skipped. The chat API does not accept Hugging Face bearer tokens.                                                                                                                                          |
| [`1fdd473f`](https://github.com/huggingface/chat-ui/commit/1fdd473f245b55f2bc46eed90abaa4e6539b0e60) | Hugging Face bearer-token sessions (#2815)            | Skipped, for the same reason.                                                                                                                                                                              |
| [`b2ccd32a`](https://github.com/huggingface/chat-ui/commit/b2ccd32a6c52111c75cb233e2f56a314c9fc2b10) | Exa key in MCP error messages (#2688)                 | Skipped. There is no Exa integration here.                                                                                                                                                                 |
| [`502dbd69`](https://github.com/huggingface/chat-ui/commit/502dbd69a359b00ab7fb7d5c82d7104c77176468) | Shared conversation ids (#2699)                       | Skipped. Shares have their own table and route, and a share id never resolves as a conversation.                                                                                                           |
| [`1b5ab3cd`](https://github.com/huggingface/chat-ui/commit/1b5ab3cdcfc7cf575f0a5f0a6145c938c20451ef) | Shared conversation links (#2697)                     | Skipped, for the same reason.                                                                                                                                                                              |
| [`21622f7b`](https://github.com/huggingface/chat-ui/commit/21622f7b60eacf4d27b63a30d29ee590d6dc3940) | Encrypt sign-in tokens in sessions (#2774)            | Not ported. Sign-in uses Better Auth, which keeps provider tokens in its own table.                                                                                                                        |
| [`42be464f`](https://github.com/huggingface/chat-ui/commit/42be464f6624e25fa7bcdb98bb904b33c0a31e12) | Log guarded DNS resolutions (#2664)                   | Skipped. It adds logging only; the address guard itself is in place.                                                                                                                                       |
| [`9ade48c3`](https://github.com/huggingface/chat-ui/commit/9ade48c31be67fe65e209ddfe8fa7e49ebc84620) | Helm setting for session coupling (#2854)             | Skipped. It changes upstream's own Helm chart.                                                                                                                                                             |
