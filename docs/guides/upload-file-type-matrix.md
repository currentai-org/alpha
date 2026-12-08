# Upload file types: what each one gets

What happens to a file a person attaches in chat, by type, from the request to the prompt. The code path
is `parseChatRequest` (`web/src/lib/chat/server/chat/parseRequest.ts`), then storage, then
`prepareTurnMedia` (`web/src/lib/chat/server/chat/prepareTurnMedia.ts`) when the turn is built. The safety
screen on the text that comes out of a file is in [`safety-screening-matrix.md`](safety-screening-matrix.md);
this page covers the file itself.

## Order of checks

1. **Count.** At most `CHAT_ATTACHMENTS_MAX_COUNT` files (10), long pastes included
   (`web/src/lib/chat/constants/uploadLimits.ts`). Over it, the request is refused with 413.
2. **The `multimodal` gate.** Shut, any file other than a long text paste is refused with 415. Open
   needs the `multimodal` flag, `MULTIMODAL_ENABLED` (a self-host edition defaults it on), and the
   scan decision described in `safety-screening-matrix.md` (`multimodalEnabled`, `multimodalMode.ts`).
3. **Signed in.** A guest's attachment is refused with 403 ("Sign in to attach files") wherever sign-in is
   offered, and on every preview or production deployment. Only local dev and CI without sign-in stay open.
4. **Size.** At most `CHAT_ATTACHMENTS_MAX_BYTES` (3,000,000 bytes) together, long pastes left out. Over
   it, 413. The cap leaves room for the message under a 4.5 MB request body (`PLATFORM_BODY_BYTES`).
5. **Sniffing.** `fileTypeFromBuffer` reads the type from the bytes. The declared type is used only when
   the bytes have no signature, which is the case for text.
6. **Type allowlist** (`acceptedAttachmentType`, `server/chat/attachmentType.ts`). A type the composer does
   not offer is dropped with its own notice, and the turn's text is still answered. A text type is cut to
   a bare `type/subtype`, because it is written into the prompt's `<document type="...">` wrapper.
7. **Documents gate.** A PDF or Word file is opened only where the `document-attachments` flag selects the
   account (`documentAttachmentsGate.ts`). Elsewhere it is dropped unopened, or, with the
   `document-text-only` flag, reduced to its text, and only that text is stored (`storage/documentTextOnly.ts`).
8. **Picture check** (`scanFileForCsam`, `storage/csamScan.ts`; extraction in
   `storage/embeddedImageScan.ts`). Every image, and every picture inside a PDF or Word file, goes to the
   configured scanner, if any. A match or an explicit verdict refuses the whole request with 422. A
   scanner that is down drops every file and the text is still answered. A file with a picture that
   cannot be checked is dropped alone, with its own notice. With no scanner configured nothing is
   checked (see the scanner section of `safety-screening-matrix.md`).
9. **24-hour allowance and My files quota.** Then the file is stored. A signed-in account is held to the
   My files totals (`constants/custodialUpload.ts`: 200 files, 250,000,000 bytes) and a guest to the guest
   totals. The 24-hour allowance is enforced only while the `attachment-allowance` flag is on, and is
   only logged otherwise (`parseRequest.ts`; numbers in `uploadLimits.ts`).

## By type

| Type | Gate | Picture check | Parsed by | Reaches the model as |
| --- | --- | --- | --- | --- |
| JPEG, PNG, WebP, GIF | `multimodal` | the image itself | sharp (libvips) | an image, on a model that takes images |
| AVIF, BMP, TIFF, HEIC, HEIF | not accepted by the server | | | the composer redraws one as JPEG first when the browser can decode it (`utils/shrinkImage.ts`), and otherwise refuses it naming the types that work |
| SVG | not accepted | | | |
| Text: `text/*`, JSON, XML, CSV | `multimodal` | none: no pixels | none | text inside a `<document>` wrapper, through the input screen |
| Long paste (`application/vnd.chatui.clipboard`) | none | none | none | message text, through the input screen. It counts toward the file count and is left out of the byte cap and My files |
| PDF | `multimodal` and `document-attachments` (or `document-text-only` for its text alone) | every embedded image | unpdf (pdf.js) | its text, through the input screen. At most 1,000 pages (`MAX_PDF_PAGES`) |
| Word (`.docx`) | the same | every embedded image | mammoth, fflate | its text, through the input screen |
| Spreadsheet, slides, OpenDocument, archives, programs, anything unrecognised | not accepted | | | |

## Limits inside the picture check

A file past any of these is dropped, and the turn is still answered (`storage/embeddedImageScan.ts`).

- 200 unique images per file.
- 45 seconds for extraction and every scan of one file.
- 50 million pixels per image.
- Archives nested at most 3 deep, and no more than 200 MB expanded, checked before inflating.
- 5 seconds for pdf.js to resolve one image object.

## Known exposure

The parsers run in the chat web process, beside its secrets: pdf.js, mammoth, fflate and libvips. That is
why the `document-attachments` flag selects accounts instead of opening for everyone, and why a PDF or
Word file from any other account is either dropped or reduced to text.
