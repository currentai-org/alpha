/**
 * Imports Alpha's Open WebUI chat file into a real Open WebUI and reads its chat lists back.
 *
 *   OPEN_WEBUI_URL=http://127.0.0.1:8080 pnpm check:open-webui-import
 *
 * Writes the file with `toOpenWebUiChat` from four fixture conversations (plain, pinned, archived, and
 * both), signs up the first user of a fresh install (who becomes its admin) with a password made here
 * and never printed, POSTs the file to `/api/v1/chats/import` the way Open WebUI's own import screen
 * does, then checks the import response and the four chat lists against what the file wrote. Meant for
 * the throwaway container in `.github/workflows/open-webui-import.yml`, never a real install: it signs
 * up an account. Exits 0 when everything matches, 1 on a mismatch, 2 when the server cannot be reached
 * or refuses a call.
 */
import "./setups/harnessEnv"; // FIRST: strip blank scaffold env so `??` reads default correctly
import { randomBytes } from "node:crypto";
import { toOpenWebUiChat } from "../src/lib/chat/shared/openWebUiImport/chatFile";
import { branchedConversation } from "../src/lib/chat/server/openWebUiImport/__tests__/alphaFixture";
import { exitCleanly } from "./exitCleanly";
import {
	LIST_PATHS,
	expectedLists,
	importMismatches,
	listMismatches,
	toImportBody,
	treeMismatches,
	type ImportedChat,
	type StoredChat,
	type ListName,
} from "./lib/openWebUiImportCheck";

const base = (process.env.OPEN_WEBUI_URL || "http://127.0.0.1:8080").replace(/\/$/, "");

class CallFailed extends Error {}

async function call<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
	const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
	if (init.token) headers.authorization = `Bearer ${init.token}`;
	const started = Date.now();
	const res = await fetch(`${base}${path}`, { ...init, headers });
	const text = await res.text();
	console.log(`${init.method ?? "GET"} ${path} → ${res.status} (${Date.now() - started} ms)`);
	if (!res.ok) throw new CallFailed(`${init.method ?? "GET"} ${path} answered ${res.status}: ${text.slice(0, 500)}`);
	return JSON.parse(text) as T;
}

async function main(): Promise<number> {
	const conversations = [
		branchedConversation({ title: "Round trip" }),
		branchedConversation({ title: "Pinned round trip", pinned: true }),
		branchedConversation({ title: "Archived round trip", archived: true }),
		branchedConversation({ title: "Pinned and archived round trip", pinned: true, archived: true }),
	];
	const file = conversations.map((c) => toOpenWebUiChat(c));
	console.log(
		`wrote ${file.length} chats: ${file.map((c) => `"${c.title}" (pinned ${c.pinned}, archived ${c.archived})`).join(", ")}`
	);

	// A throwaway account in a throwaway container; the password lives only in this process.
	const { token } = await call<{ token: string }>("/api/v1/auths/signup", {
		method: "POST",
		body: JSON.stringify({
			name: "CI import check",
			email: "ci-import@example.org",
			password: randomBytes(24).toString("hex"),
		}),
	});

	const imported = await call<ImportedChat[]>("/api/v1/chats/import", {
		method: "POST",
		token,
		body: JSON.stringify(toImportBody(file)),
	});
	console.log(
		`import returned ${imported.length} chats: ${imported.map((c) => `"${c.title}" (pinned ${c.pinned}, archived ${c.archived})`).join(", ")}`
	);

	const lists = {} as Record<ListName, { title: string }[]>;
	for (const name of Object.keys(LIST_PATHS) as ListName[]) {
		lists[name] = await call<{ title: string }[]>(LIST_PATHS[name], { token });
		console.log(`${LIST_PATHS[name]} lists ${JSON.stringify(lists[name].map((c) => c.title).sort())}`);
	}

	// The stored chat, read back the way Open WebUI opens it, so a tree the import echoed but did not keep
	// still fails.
	const trees: string[] = [];
	for (const entry of file) {
		const got = imported.find((c) => c.title === entry.title);
		if (!got) continue;
		const stored = await call<StoredChat>(`/api/v1/chats/${got.id}`, { token });
		const branches = Object.values(entry.chat.history.messages).filter((m) => m.childrenIds.length > 1).length;
		const found = treeMismatches(entry, stored);
		console.log(
			`"${entry.title}": ${Object.keys(entry.chat.history.messages).length} messages, ${branches} branch points, ${found.length ? `${found.length} differences` : "tree kept"}`
		);
		trees.push(...found);
	}

	const mismatches = [...importMismatches(file, imported), ...listMismatches(expectedLists(file), lists), ...trees];
	if (mismatches.length) {
		for (const m of mismatches) console.error(`MISMATCH ${m}`);
		return 1;
	}
	console.log(
		`OK: Open WebUI imported all ${file.length} chats, lists every fixture title with pinned and archived as written, and keeps every message tree with its branches`
	);
	return 0;
}

main()
	.then((code) => exitCleanly(code))
	.catch((err) => {
		console.error(err instanceof CallFailed ? err.message : err);
		exitCleanly(2);
	});
