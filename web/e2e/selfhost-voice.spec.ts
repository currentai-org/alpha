// Read-aloud and dictation in a browser on the self-host deploy stack, with deploy/compose.yaml's `speech`
// and `dictation` profiles on and no Hugging Face token, so the only voice services the page can reach are
// the local Kokoro and Whisper containers. The CI smoke for those profiles posts straight to web's API;
// this spec presses the controls a person presses:
// - A guest sets Read aloud to Always in the composer's + menu and asks a question. The reply's clip comes
//   back from the local speech service, the player under the reply decodes its length, and Play plays it.
// - A guest presses Dictate with the page's microphone replaced by a WAV of a spoken sentence, confirms,
//   and the composer holds the sentence's words, unsent.
//
// Run by .github/deploy-dictation-smoke.sh browser, which brings the stack up with aimock as the chat model,
// has Kokoro speak the sentence as SELFHOST_VOICE_WAV, runs this spec, then stops the speech service and
// requires the read-aloud test to fail:
//   cd web && SELFHOST_VOICE_WAV=/path/sentence.wav pnpm exec playwright test --config=e2e/selfhost-voice.config.ts
//
// Environment: SELFHOST_BASE_URL (default http://localhost:3000), SELFHOST_VOICE_WAV (the spoken sentence),
// SELFHOST_VOICE_WORDS (comma-separated words the transcript must hold; default sentence,machine).
import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { dismissWelcome } from './selfhost-stack';
import { closeComposerMenu, openComposerTool, toolGroup } from './scenarios/helpers/composerMenu';

const COMPOSER = 'Message AI Potluck';
const DICTATE = 'Dictate your message (voice input, not read-aloud)';
const WORDS = (process.env.SELFHOST_VOICE_WORDS ?? 'sentence,machine')
	.split(',')
	.map((w) => w.trim().toLowerCase())
	.filter(Boolean);

function audioFormat(b: Buffer): string | undefined {
	const ascii = (from: number, to: number) => b.subarray(from, to).toString('latin1');
	if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
	if (ascii(0, 4) === 'OggS') return 'ogg';
	if (ascii(0, 4) === 'fLaC') return 'flac';
	if (ascii(0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'mp3';
	return undefined;
}

async function openComposer(page: Page): Promise<void> {
	await dismissWelcome(page);
	await page.goto('/', { waitUntil: 'commit' });
	await page.getByLabel(COMPOSER).click({ timeout: 60_000 });
}

test('a guest with read-aloud on Always hears the reply from the local speech service', async ({
	page
}) => {
	await openComposer(page);

	// The Read aloud group is offered only while the read-aloud flag is on, which a self-host turns on when
	// READ_ALOUD_BASE_URL is set (flags.ts). A hidden group means the stack's setting and the page disagree.
	await openComposerTool(page, 'Read aloud', { timeout: 15_000 }).catch(() => {});
	const group = toolGroup(page, 'Read aloud');
	await expect(
		group,
		'the + menu offers no Read aloud on a stack with the speech profile on'
	).toBeVisible();
	const always = group.getByRole('menuitemradio', { name: /^Always\b/ });
	await always.click();
	await expect(always, 'choosing read-aloud Always did not take').toHaveAttribute(
		'aria-checked',
		'true'
	);
	await closeComposerMenu(page);

	// A plain question, so the clip can only come from the Always mode speaking the finished answer.
	const composer = page.getByLabel(COMPOSER);
	await composer.fill('In one short sentence, what is bread made from?');
	await composer.press('Enter');
	await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
	const conversationId = page.url().match(/\/conversation\/([a-f0-9]+)/)?.[1];
	if (!conversationId) throw new Error(`no conversation id in ${page.url()}`);

	const reply = page.locator('[data-message-role="assistant"]').last();
	await expect(reply.getByRole('button', { name: 'Retry' }), 'the turn never finished').toBeVisible(
		{
			timeout: 150_000
		}
	);
	const replyText = (await reply.locator('.prose').allInnerTexts()).join('\n').trim();
	expect(replyText.length, `the reply is empty: "${replyText}"`).toBeGreaterThan(10);

	// The server's record of the synthesis: a clip URL, or `skipped` when the speech service did not answer.
	type Mcp = { audio?: string; skipped?: boolean; skipMs?: number };
	let mcp: Mcp | undefined;
	await expect
		.poll(
			async () => {
				const res = await page.request.get(`/chat/api/v2/conversations/${conversationId}`);
				if (!res.ok()) return false;
				const body = (await res.json()) as {
					json?: { messages?: Array<{ from: string; mcp?: Mcp }> };
				};
				mcp = (body.json?.messages ?? []).filter((m) => m.from === 'assistant').at(-1)?.mcp;
				return Boolean(mcp?.audio || mcp?.skipped);
			},
			{
				message:
					'the reply carries neither a clip nor a recorded speech timeout, so no synthesis ran',
				timeout: 150_000,
				intervals: [2_000]
			}
		)
		.toBe(true);
	expect(
		mcp?.audio,
		`the local speech service did not answer (the server gave up after ${mcp?.skipMs}ms), so the reply has no audio`
	).toBeTruthy();

	const clip = await page.request.get(mcp!.audio!, { timeout: 30_000 });
	const bytes = await clip.body();
	const format = audioFormat(bytes);
	test.info().annotations.push({
		type: 'read-aloud clip',
		description: `${clip.status()} ${clip.headers()['content-type'] ?? ''} ${bytes.length} bytes, ${format ?? 'no audio header'}`
	});
	expect(clip.status(), `fetching the clip returned ${clip.status()}`).toBeLessThan(300);
	expect(format, 'the clip does not start with any audio file header').toBeTruthy();
	expect(
		bytes.length,
		`the clip is ${bytes.length} bytes, too small for a spoken sentence`
	).toBeGreaterThan(4_000);

	// What a person meets: the player decodes a length from the clip, and Play moves the elapsed time.
	const play = reply.getByRole('button', { name: 'Play' });
	await expect(play, 'the reply has a clip but no enabled Play button').toBeEnabled({
		timeout: 30_000
	});
	const player = reply.locator('[data-audio-player]');
	await expect(player, 'the player never decoded a length from the clip').toContainText(
		/\/ \d+:\d\d/,
		{
			timeout: 15_000
		}
	);
	await play.click();
	// The player prints "elapsed / length"; the elapsed half leaves 0:00 only while the clip plays.
	await expect
		.poll(async () => (await player.innerText()).match(/(\d+:\d\d) \/ /)?.[1] ?? '', {
			message: 'pressing Play did not move the elapsed time off 0:00',
			timeout: 15_000
		})
		.toMatch(/^(?!0:00$)\d+:\d\d$/);
});

test('a guest who presses Dictate gets the spoken sentence in the composer from the local transcriber', async ({
	page
}) => {
	const wav = process.env.SELFHOST_VOICE_WAV;
	if (!wav)
		throw new Error(
			'SELFHOST_VOICE_WAV is not set: .github/deploy-dictation-smoke.sh browser sets it'
		);
	// The page's microphone is the WAV on a loop: getUserMedia is replaced for this page with a Web Audio
	// stream, as voice-and-attachments.spec.ts does. Everything from the stream on is the app's own code.
	await page.addInitScript((wavBase64: string) => {
		navigator.mediaDevices.getUserMedia = async () => {
			const ctx = new AudioContext();
			const raw = Uint8Array.from(atob(wavBase64), (c) => c.charCodeAt(0));
			const source = ctx.createBufferSource();
			source.buffer = await ctx.decodeAudioData(raw.buffer);
			source.loop = true;
			const out = ctx.createMediaStreamDestination();
			source.connect(out);
			source.start();
			return out.stream;
		};
	}, readFileSync(wav).toString('base64'));
	await openComposer(page);
	const composer = page.getByLabel(COMPOSER);

	const dictate = page.getByRole('button', { name: DICTATE });
	await expect(
		dictate,
		'no Dictate control on a stack with the dictation profile on'
	).toBeVisible();
	await dictate.click();
	const recorder = page.getByRole('group', { name: 'Voice recording' });
	await expect(recorder, 'pressing Dictate did not start a recording').toBeVisible();
	// The recorder records in real time and nothing on the page marks the end of a pass; Kokoro's sentence
	// runs about 3 s, so 5 s holds every word.
	await page.waitForTimeout(5_000);

	const transcribed = page.waitForResponse(
		(r) => r.url().includes('/api/transcribe') && r.request().method() === 'POST',
		{ timeout: 120_000 }
	);
	await recorder.getByRole('button', { name: 'Confirm and transcribe (Enter)' }).click();
	const res = await transcribed;
	const raw = await res.text();
	expect(res.status(), `the transcribe route answered ${res.status()}: ${raw.slice(0, 300)}`).toBe(
		200
	);

	await expect(recorder, 'the recorder stayed up after transcribing').toBeHidden({
		timeout: 30_000
	});
	const heard = async () => (await composer.inputValue()).toLowerCase();
	for (const word of WORDS) {
		await expect
			.poll(heard, {
				message: `the composer should hold "${word}"; the route returned ${raw.slice(0, 200)}`,
				timeout: 10_000
			})
			.toContain(word);
	}
	await expect(
		page.locator('[data-message-role="user"]'),
		'dictation sent the message'
	).toHaveCount(0);
});
