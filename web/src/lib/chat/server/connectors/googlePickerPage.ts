// The page that opens the Google Picker, where a person chooses the Drive files chat may read. Under
// `drive.file` Google lets Alpha's client read a file only once the person picked it there with Alpha's
// app id, so this page is the whole grant: it records nothing of its own, and the connector's next Drive
// read reaches exactly the picked files.
//
// The Picker's token is asked of Google here, in the browser, through Google Identity Services, for
// `drive.file` alone. The server's own token for this person also reads Gmail and Calendar, so it never
// comes to this page: a script that got onto the page could reach at most the files the person picks.
//
// It is a standalone page with its own Content-Security-Policy, so Google's scripts and frames are
// allowed here and nowhere else in the app (sveltekit.config.js keeps them out of every other page).
import { randomBytes } from "node:crypto";
import type { GooglePickerApp } from "./google";

export type PickerPageInput = GooglePickerApp & {
	/** The operator's Google client: the Picker token comes from it, so picked files go to Alpha's app. */
	clientId: string;
	/** The connected Google account, so Google's popup goes straight to it. */
	loginHint: string;
	/** Where the page sends the person once they pick or cancel. Same-origin path. */
	returnTo: string;
};

const escapeHtml = (s: string) =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** JSON safe inside a <script> block: no `<` can close it early. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

// Google opens its token popup only from a click, so the button asks for a drive.file token, then opens
// the Picker with it. Picking or cancelling returns to settings, with the count picked.
const SCRIPT = `
const cfg = JSON.parse(document.getElementById("picker-config").textContent);
const button = document.getElementById("choose");
const note = document.getElementById("note");
const done = (q) => { location.replace(cfg.returnTo + q); };
let ready = 0;
const loaded = () => { if (++ready === 2) button.disabled = false; };
// The loaders are added from here, not as tags with onload attributes: the nonce admits no inline
// handler, and strict-dynamic admits a script this nonced one creates.
for (const [src, onload] of [
	["https://apis.google.com/js/api.js", () => gapi.load("picker", loaded)],
	["https://accounts.google.com/gsi/client", loaded],
]) {
	const tag = document.createElement("script");
	tag.src = src;
	tag.async = true;
	tag.addEventListener("load", onload);
	document.head.append(tag);
}
const openPicker = (token) => {
	const view = new google.picker.DocsView(google.picker.ViewId.DOCS).setIncludeFolders(true);
	new google.picker.PickerBuilder()
		.enableFeature(google.picker.Feature.MULTISELECT_ENABLED)
		.setAppId(cfg.appId)
		.setDeveloperKey(cfg.apiKey)
		.setOAuthToken(token)
		.setOrigin(location.origin)
		.addView(view)
		.setCallback((data) => {
			const action = data[google.picker.Response.ACTION];
			if (action === google.picker.Action.PICKED) done("?google=picked&n=" + data[google.picker.Response.DOCUMENTS].length);
			else if (action === google.picker.Action.CANCEL) done("");
		})
		.build()
		.setVisible(true);
};
button.addEventListener("click", () => {
	google.accounts.oauth2
		.initTokenClient({
			client_id: cfg.clientId,
			scope: "https://www.googleapis.com/auth/drive.file",
			login_hint: cfg.loginHint,
			callback: (res) => {
				if (res.access_token) openPicker(res.access_token);
				else note.textContent = "Google did not give access. Try again, or ask whoever runs this server to check the Picker setup.";
			},
			error_callback: () => {
				note.textContent = "Google's window closed or could not open. Try again, or ask whoever runs this server to check the Picker setup.";
			},
		})
		.requestAccessToken({ prompt: "" });
});
`;

/**
 * The policy for this page alone. The nonce admits the page's one script, and strict-dynamic admits
 * Google's two loaders it adds and the modules they fetch. Google's sign-in popup and the Picker draw in
 * frames from accounts.google.com and docs.google.com; everything else stays shut.
 */
export function pickerPageCsp(nonce: string): string {
	return [
		"default-src 'none'",
		`script-src 'nonce-${nonce}' 'strict-dynamic' https://apis.google.com https://accounts.google.com`,
		"frame-src https://docs.google.com https://drive.google.com https://accounts.google.com",
		"connect-src https://*.googleapis.com https://apis.google.com https://accounts.google.com",
		"style-src 'unsafe-inline' https://*.google.com https://*.gstatic.com",
		"img-src data: https://*.google.com https://*.googleusercontent.com https://*.gstatic.com",
		"font-src https://fonts.gstatic.com",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	].join("; ");
}

export function googlePickerPage(input: PickerPageInput, nonce = randomBytes(16).toString("base64")): Response {
	const config = scriptJson({
		appId: input.appId,
		apiKey: input.apiKey,
		clientId: input.clientId,
		loginHint: input.loginHint,
		returnTo: input.returnTo,
	});
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Choose Drive files</title></head><body><h1>Choose Drive files</h1><p>Chat reads only the files you pick. Google asks you to confirm your account first.</p><p><button id="choose" type="button" disabled>Choose files in Google Drive</button></p><p id="note" role="status"></p><p><a href="${escapeHtml(input.returnTo)}">Back to Connectors</a></p><script type="application/json" id="picker-config">${config}</script><script nonce="${nonce}">${SCRIPT}</script></body></html>`;
	return new Response(html, {
		status: 200,
		headers: {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"x-robots-tag": "noindex",
			"content-security-policy": pickerPageCsp(nonce),
		},
	});
}
