// e2e-product: @chat
// e2e-area: @history
// A visitor sorts chats into folders and never loses one: from the side rail they make a folder, make a
// second inside it, move a chat into the inner one from the chat's own menu, rename both, then delete
// the outer folder, and the chat is back in the side rail's list, after a reload too. Every step starts
// from the side rail, with no typed URL. The chat is created through the API with no message, so the
// test costs no model turn.
import { test, expect } from './helpers/test';
import { chatEntry } from './helpers/chatEntry';
import { signInAsFreshUser } from './helpers/session';
import { createChat, railLink } from './helpers/sideRail';
import type { Page } from '@playwright/test';

test.use({ viewport: { width: 1280, height: 800 } });

// The nav renders twice (desktop rail and mobile drawer); `:visible` picks this viewport's.
const folderRow = (page: Page, name: string) =>
	page.locator('[data-folder]:visible').filter({ hasText: new RegExp(`^\\s*${name}\\s*$`) });

/** Names a folder in the folder dialog and waits for the request `method` it sends. */
async function nameFolder(page: Page, name: string, method: 'POST' | 'PATCH') {
	const dialog = page.getByTestId('folder-name-dialog');
	await expect(dialog).toBeVisible();
	await dialog.getByLabel('Folder name').fill(name);
	const saved = page.waitForResponse(
		(r) => r.request().method() === method && r.url().includes('/api/v2/folders')
	);
	await dialog.getByRole('button', { name: 'Save', exact: true }).click();
	const res = await saved;
	expect(res.ok(), `saving the folder answered ${res.status()}`).toBe(true);
	await expect(dialog).toBeHidden();
}

/** Opens a folder row's Folder actions menu and picks `item`. */
async function chooseFromFolderMenu(page: Page, name: string, item: string) {
	const row = folderRow(page, name);
	await expect(row, `no folder row named ${name}`).toBeVisible({ timeout: 20_000 });
	await row.hover();
	await row.locator('xpath=..').getByRole('button', { name: 'Folder actions' }).click();
	await page.getByRole('menuitem', { name: item, exact: true }).click();
}

test(
	'a chat moved into a nested folder survives renaming both folders and deleting the outer one, back in the side rail list',
	{ tag: ['@preview-only', '@mock-model'] },
	async ({ page }) => {
		test.setTimeout(180_000);
		await signInAsFreshUser(page);

		const stamp = Date.now();
		const chatTitle = `Folder target ${stamp}`;
		const outer = `Work ${stamp}`;
		const inner = `Grants ${stamp}`;
		const outerRenamed = `Projects ${stamp}`;
		const innerRenamed = `Funding ${stamp}`;
		const chatId = await createChat(page, chatTitle);
		// The test fixture presses past the first-run welcome whenever it shows.
		await page.goto(chatEntry(), { waitUntil: 'load' });
		await expect(railLink(page, chatId)).toBeVisible({ timeout: 20_000 });

		// A folder from the Folders section's own button, and a second inside it from its menu.
		await page
			.getByRole('button', { name: 'New folder', exact: true })
			.locator('visible=true')
			.click();
		await nameFolder(page, outer, 'POST');
		await chooseFromFolderMenu(page, outer, 'New subfolder');
		await nameFolder(page, inner, 'POST');
		await expect(
			folderRow(page, inner),
			'the new subfolder does not show under its folder'
		).toBeVisible();

		// The chat's own menu moves it into the inner folder; it leaves the plain list.
		const link = railLink(page, chatId);
		await link.hover();
		await link.locator('xpath=..').getByRole('button', { name: 'Conversation actions' }).click();
		await page.getByRole('menuitem', { name: 'Move to folder', exact: true }).click();
		const moved = page.waitForResponse(
			(r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/v2/conversations/${chatId}`)
		);
		await page.getByRole('menuitem', { name: inner, exact: true }).click();
		expect((await moved).ok(), 'moving the chat into the folder was refused').toBe(true);
		await expect(
			railLink(page, chatId),
			'a chat in a folder still shows in the plain list'
		).toHaveCount(0);

		// Rename both.
		await chooseFromFolderMenu(page, outer, 'Rename folder');
		await nameFolder(page, outerRenamed, 'PATCH');
		await chooseFromFolderMenu(page, inner, 'Rename folder');
		await nameFolder(page, innerRenamed, 'PATCH');
		await expect(folderRow(page, outerRenamed)).toBeVisible();
		await expect(folderRow(page, innerRenamed)).toBeVisible();

		// Choosing the inner folder shows the chat in it.
		await folderRow(page, innerRenamed).click();
		await expect(
			railLink(page, chatId),
			'the chosen folder does not list the chat moved into it'
		).toBeVisible({
			timeout: 20_000
		});

		// Deleting the outer folder takes the inner one with it, and no chat: it is back in the list.
		await chooseFromFolderMenu(page, outerRenamed, 'Delete folder');
		const confirm = page.getByTestId('delete-folder-dialog');
		await expect(confirm).toBeVisible();
		const deleted = page.waitForResponse(
			(r) => r.request().method() === 'DELETE' && r.url().includes('/api/v2/folders/')
		);
		await confirm.getByRole('button', { name: 'Delete folder', exact: true }).click();
		expect((await deleted).ok(), 'deleting the folder was refused').toBe(true);
		await expect(folderRow(page, outerRenamed)).toHaveCount(0);
		await expect(folderRow(page, innerRenamed)).toHaveCount(0);
		await expect(railLink(page, chatId), 'the chat left the side rail with its folder').toBeVisible(
			{
				timeout: 20_000
			}
		);

		await page.reload({ waitUntil: 'load' });
		await expect(
			railLink(page, chatId),
			'after a reload the chat is not in the side rail'
		).toBeVisible({
			timeout: 20_000
		});
		await expect(folderRow(page, outerRenamed)).toHaveCount(0);
	}
);
