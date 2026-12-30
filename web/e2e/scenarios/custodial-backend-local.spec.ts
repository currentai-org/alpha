// e2e-product: @chat
// e2e-area: @storage
import { test, expect, type Page } from './helpers/test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';
import { S3Client, GetObjectCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { freshTestEmail, signInWithEmailOtp } from './helpers/signIn';
import { setFlagOverrides } from './helpers/flagOverride';
import { chatEntry } from './helpers/chatEntry';
import { composerHydrated } from './helpers/composer';
import { sslFor } from './helpers/db';
import { turnDone } from './helpers/turn';
import { startChattingPastWelcome } from './helpers/welcome';

// a self-hosted Alpha keeps people's files in its own S3-compatible bucket or on local disk.
// The app runs from the checked-out tree beside its store (storage-local.sh, storage-local.yml), so
// this spec can read the store directly and check what the backend was handed: an age file sealed to
// the owner, never the bytes the person uploaded.
//
// @local-storage: left out of every run but storage-local.yml's (SCENARIO_LOCAL_STORAGE=1), which
// runs it once per backend with CUSTODIAL_STORAGE_BACKEND set to s3 (SeaweedFS) and then to local.
const DATABASE_URL = process.env.SCENARIO_DATABASE_URL;
const BACKEND = process.env.CUSTODIAL_STORAGE_BACKEND;

/** The object's bytes, read straight from the store the app was configured with, bypassing the app. */
async function storedBytes(objectPath: string): Promise<Buffer> {
	if (BACKEND === 'local') {
		return readFile(path.join(process.env.CUSTODIAL_LOCAL_DIR!, ...objectPath.split('/')));
	}
	const res = await s3Client().send(
		new GetObjectCommand({ Bucket: process.env.CUSTODIAL_S3_BUCKET!, Key: objectPath })
	);
	return Buffer.from(await res.Body!.transformToByteArray());
}

function s3Client(): S3Client {
	return new S3Client({
		endpoint: process.env.CUSTODIAL_S3_ENDPOINT,
		region: process.env.CUSTODIAL_S3_REGION,
		forcePathStyle: true
	});
}

/** Uploads one text file through My files' own file input, retried until the request is sent: before
 *  hydration the input has no change handler yet, and a file set then is dropped. */
async function uploadThroughPage(page: Page, name: string, body: string): Promise<void> {
	await expect(async () => {
		const uploaded = page.waitForResponse(
			(r) => r.request().method() === 'POST' && r.url().includes('/api/storage'),
			{ timeout: 10_000 }
		);
		await page
			.locator('input[type=file]')
			.first()
			.setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(body) });
		const res = await uploaded;
		expect(res.ok(), `the upload answered ${res.status()}: ${await res.text()}`).toBe(true);
	}).toPass({ timeout: 45_000 });
}

test.beforeAll(async () => {
	if (BACKEND !== 's3') return;
	// The server may not have the bucket yet. An existing one answers BucketAlreadyOwnedByYou, which is fine.
	await s3Client()
		.send(new CreateBucketCommand({ Bucket: process.env.CUSTODIAL_S3_BUCKET! }))
		.catch((e: { name?: string }) => {
			if (e.name !== 'BucketAlreadyOwnedByYou' && e.name !== 'BucketAlreadyExists') throw e;
		});
});

test(
	"a self-hosted Alpha keeps a person's uploaded file in its own store as ciphertext, and gives it back to them intact",
	{ tag: '@local-storage' },
	async ({ page, context, baseURL }) => {
		test.setTimeout(120_000);
		expect(['s3', 'local'], 'storage-local.sh sets CUSTODIAL_STORAGE_BACKEND').toContain(BACKEND);
		await setFlagOverrides(context, baseURL!, { 'custodial-storage-view': true });
		await signInWithEmailOtp(page, DATABASE_URL!, freshTestEmail());

		await page.goto('/storage', { waitUntil: 'commit' });
		await expect(page.getByRole('heading', { name: 'Your files', level: 1 })).toBeVisible({
			timeout: 30_000
		});

		const name = 'board-minutes.txt';
		const body = `Board minutes ${crypto.randomUUID()}\n- approve the self-hosting budget\n`;
		await uploadThroughPage(page, name, body);
		await expect(page.getByRole('button', { name: `Delete ${name}` })).toBeVisible({
			timeout: 30_000
		});

		const listed = await page.request.get('/chat/api/storage');
		expect(listed.status()).toBe(200);
		const stored = ((await listed.json()) as { files: { path: string }[] }).files
			.map((f) => f.path)
			.find((p) => p.endsWith(`/${name}`));
		expect(stored, 'the app does not list the file it just accepted').toBeTruthy();

		// What the backend holds: an age file (CUSTODIAL_SEAL_WRITES is on), with none of the text in it.
		const raw = await storedBytes(stored!);
		expect(
			raw.subarray(0, 21).toString('latin1'),
			`${BACKEND} holds something other than an age file at ${stored}`
		).toBe('age-encryption.org/v1');
		expect(
			raw.includes(Buffer.from('self-hosting budget')),
			'the plaintext reached the store'
		).toBe(false);

		// What the person gets back through the app: their own bytes, opened with their key.
		const back = await page.request.get(
			`/chat/api/storage/file?path=${encodeURIComponent(stored!)}`
		);
		expect(back.status()).toBe(200);
		expect(await back.text()).toBe(body);

		test.info().annotations.push({
			type: 'store check',
			description: `${BACKEND}: ${stored} is ${raw.length} bytes of age ciphertext; the app returned the ${body.length}-byte original`
		});
	}
);

// A chat attachment the bucket does not take is kept in Postgres instead. The folder it would be written
// to is made unwritable, so the write fails as a store that is down does, and the row is read directly.
// Then the owner's key is made unreadable too: with nothing to seal to, the file is refused on the
// composer and no row is written. Local disk only, since the spec breaks the store by its own files.
test(
	'an attachment the store cannot take is kept in Postgres as ciphertext and still opens, and is refused on the composer when it cannot be sealed',
	{ tag: '@local-storage' },
	async ({ page, context, baseURL }) => {
		test.skip(BACKEND !== 'local', 'breaks the store through its directory');
		test.setTimeout(180_000);
		const root = process.env.CUSTODIAL_LOCAL_DIR!;
		const sql = postgres(DATABASE_URL!, { ssl: sslFor(DATABASE_URL!), max: 1 });
		try {
			await setFlagOverrides(context, baseURL!, {
				'custodial-storage-view': true,
				multimodal: true
			});
			const email = freshTestEmail();
			await signInWithEmailOtp(page, DATABASE_URL!, email);
			const welcome = page.getByRole('dialog', { name: 'Welcome to Alpha' });
			await page.addLocatorHandler(welcome, () => startChattingPastWelcome(welcome));
			await page.goto(chatEntry(), { waitUntil: 'commit' });
			await composerHydrated(page);
			// The chat account, which files are stored under, has its own id beside the sign-in one.
			const [account] = await sql<{ id: string }[]>`
				select id from users where doc->>'email' = ${email}`;
			expect(account, 'the chat account was never made').toBeTruthy();
			const userId = account.id;

			// A file where the conversations folder belongs: every attachment write under it fails.
			await mkdir(path.join(root, 'users', userId), { recursive: true });
			await writeFile(path.join(root, 'users', userId, 'conversations'), '');

			const composer = page.getByLabel('Message AI Potluck');
			await composer.click({ timeout: 30_000 });
			const attach = async (name: string, body: string) => {
				const dataTransfer = await page.evaluateHandle(
					({ name, body }) => {
						const dt = new DataTransfer();
						dt.items.add(new File([body], name, { type: 'text/plain' }));
						return dt;
					},
					{ name, body }
				);
				await page
					.getByRole('form', { name: 'file dropzone' })
					.dispatchEvent('dragenter', { dataTransfer });
				await page.getByText('Drop files to attach').dispatchEvent('drop', { dataTransfer });
				await expect(page.getByText(name).first(), `${name} never attached`).toBeVisible();
			};

			const body = `Rota ${crypto.randomUUID()}: Saturday bread, Sunday soup`;
			await attach('rota.txt', body);
			await composer.fill('What is on the rota?');
			await composer.press('Enter');
			await page.waitForURL(/\/conversation\/[a-f0-9]+/, { timeout: 60_000 });
			const conversationId = new URL(page.url()).pathname.split('/').pop()!;
			await expect(
				turnDone(page.locator('[data-message-role="assistant"]').last()),
				'the turn never finished'
			).toBeVisible({ timeout: 60_000 });

			const rows = () =>
				sql<{ data: Buffer }[]>`select data from files where conversation_id = ${conversationId}`;
			const [row, ...others] = await rows();
			expect(row, 'the attachment never reached the files table').toBeTruthy();
			expect(others).toHaveLength(0);
			expect(row.data.subarray(0, 21).toString('latin1')).toBe('age-encryption.org/v1');
			expect(row.data.includes(Buffer.from('Saturday bread')), 'the row holds the text').toBe(
				false
			);

			const sha = createHash('sha256').update(body).digest('hex');
			const back = await page.request.get(`/conversation/${conversationId}/output/${sha}`);
			expect(back.status()).toBe(200);
			expect(await back.text()).toBe(body);

			// The owner's key can no longer be read either.
			const recipient = path.join(root, '_keys', 'user', `${userId}.recipient`);
			await rm(recipient);
			await mkdir(recipient);
			await attach('menu.txt', 'Monday stew');
			await composer.fill('And the menu?');
			await composer.press('Enter');
			await expect(page.getByTestId('attachment-refusal')).toContainText(
				"Alpha couldn't store your attachment safely",
				{ timeout: 30_000 }
			);
			await expect(composer, 'the refused question was lost').toHaveValue('And the menu?');
			await expect(page.getByText('menu.txt'), 'the refused file stayed').toHaveCount(0);
			expect(await rows(), 'a refused file was stored').toHaveLength(1);
		} finally {
			await sql.end({ timeout: 5 });
		}
	}
);
