// What the specs that run against the composed self-host stack share (owui-migrate.spec.ts, selfhost-files.spec.ts,
// selfhost-imports.spec.ts, selfhost-flags.spec.ts, selfhost-signin.spec.ts): `docker compose` in
// selfhost/, a psql on the stack's database, and sign-in by email code read from that database.
//
// Sign-in: the stack has no OIDC or dev login. Email-code sign-in is the real route, and a self-host with no
// mailer refuses it, so a stack these specs sign in on boots with Mailpit as its mailer
// (.github/selfhost-mailpit.compose.yaml in COMPOSE_FILE). Better Auth writes the code to the `verification`
// table before it sends, so a spec requests a code through the real endpoint and reads it from the stack's
// database, the way scripts/staff-session.mjs does against a deployment. No auth code is added or bypassed.
//
// Environment: SELFHOST_DIR (default ../selfhost, relative to web/), SELFHOST_COMPOSE_PROFILE (default
// local; comma-separated for several), and COMPOSE_FILE from the job's environment.
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startChattingPastWelcome } from './scenarios/helpers/welcome';

const selfhostDir = resolve(process.env.SELFHOST_DIR ?? '../selfhost');
const profiles = (process.env.SELFHOST_COMPOSE_PROFILE ?? 'local')
	.split(',')
	.map((p) => p.trim())
	.filter(Boolean)
	.flatMap((p) => ['--profile', p]);

/**
 * The setup code the first password account on a stack with no mailer must send, worked out from the stack's
 * .env as deploy/first-sign-up-code.sh does. "" when the directory has no .env with a BETTER_AUTH_SECRET.
 */
export function setupCode(): string {
	const envFile = resolve(selfhostDir, '.env');
	if (!existsSync(envFile)) return '';
	const lines = readFileSync(envFile, 'utf8').split('\n');
	const line = lines.filter((l) => l.startsWith('BETTER_AUTH_SECRET=')).pop();
	const secret = line?.slice('BETTER_AUTH_SECRET='.length).replace(/^["']|["']$/g, '') ?? '';
	if (!secret) return '';
	return createHmac('sha256', secret).update('alpha-first-sign-up').digest('hex').slice(0, 12);
}

/** The sign-up request header that carries setupCode(), or none when there is no code to send. */
export function setupCodeHeaders(): Record<string, string> {
	const code = setupCode();
	return code ? { 'x-alpha-setup-code': code } : {};
}

/**
 * Signs a new person up with a password on the stack at `base`. Better Auth takes three sign-ups from one address
 * before it asks for a pause, which specs that run side by side reach, so a 429 is waited out for as long as its
 * answer says and tried again.
 */
export async function signUp(
	request: APIRequestContext,
	base: string,
	person: { email: string; password: string }
): Promise<void> {
	const send = () =>
		request.post('/chat/api/auth/sign-up/email', {
			headers: { 'Content-Type': 'application/json', Origin: base, ...setupCodeHeaders() },
			data: { ...person, name: '' }
		});
	let answer = await send();
	for (let tries = 1; answer.status() === 429 && tries < 5; tries++) {
		const seconds = Number(answer.headers()['x-retry-after']) || 10;
		await new Promise((done) => setTimeout(done, (seconds + 1) * 1000));
		answer = await send();
	}
	expect(answer.status(), `sign-up answers 200: ${await answer.text()}`).toBe(200);
}

/** `docker compose` in the stack's directory, with COMPOSE_FILE from the job's environment. */
export function compose(
	args: string[],
	opts: { input?: string; env?: Record<string, string> } = {}
): string {
	const envArgs = Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
	const [sub, ...rest] = args;
	const withEnv = sub === 'exec' ? [sub, '-T', ...envArgs, ...rest] : args;
	return execFileSync('docker', ['compose', ...profiles, ...withEnv], {
		cwd: selfhostDir,
		input: opts.input,
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
		stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'inherit']
	});
}

/** psql on one of the stack's databases, statements on stdin, unaligned tuples out. */
export const psql = (database: string, input: string) =>
	compose(['exec', 'db', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'alpha', '-d', database, '-qAt'], {
		input
	});

/** Runs one query on Alpha's database and returns its unaligned output. */
export type AlphaQuery = (sql: string) => string;

/** The sign-in code Better Auth stored for `email`; the row is "<code>:<attempts>". */
async function readSignInCode(email: string, query: AlphaQuery): Promise<string> {
	const identifier = `sign-in-otp-${email.toLowerCase()}`;
	for (let attempt = 0; attempt < 20; attempt++) {
		const value = query(
			`select value from verification where identifier = '${identifier}' order by created_at desc limit 1;`
		).trim();
		if (value) return value.slice(0, 6);
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(`no sign-in code reached the stack's verification table for ${email}`);
}

/** Signs `email` in through the real email-code routes; a new address makes a new account. The code is read
 *  from the compose stack's database unless `query` reads Alpha's database some other way. */
export async function signInByEmailCode(
	request: APIRequestContext,
	base: string,
	email: string,
	query: AlphaQuery = (sql) => psql('alpha', sql)
): Promise<void> {
	const headers = { 'Content-Type': 'application/json', Origin: base };
	const sent = await request.post('/chat/api/auth/email-otp/send-verification-otp', {
		headers,
		data: { email, type: 'sign-in' }
	});
	expect(sent.status(), 'the code request is accepted').toBe(200);
	const signedIn = await request.post('/chat/api/auth/sign-in/email-otp', {
		headers,
		data: { email, otp: await readSignInCode(email, query) }
	});
	expect(signedIn.status(), `the code signs ${email} in`).toBe(200);
	const session = await (await request.get('/chat/api/auth/get-session')).json();
	expect(session?.user?.email, 'the session is the account the code was sent to').toBe(email);
}

/** Answers the "Welcome to Alpha" dialog whenever it covers the page. */
export async function dismissWelcome(page: Page) {
	const welcome = page.getByRole('dialog', { name: 'Welcome to Alpha' });
	await page.addLocatorHandler(welcome, () => startChattingPastWelcome(welcome));
}
