// Uses a Chromium webview (WebView2 on Windows) through its debugging port.
const KEYS = { down: ["ArrowDown", 40], end: ["End", 35], return: ["Enter", 13, "\r"] };
const FIND = `(kind, name) => [...document.querySelectorAll({
	button: "button", field: "input:not([type=password]):not([type=checkbox]):not([aria-hidden=true])", secret: "input[type=password]", area: "textarea"
}[kind])].find((e) => e.checkVisibility() && (!name || [e.innerText, e.ariaLabel, ...(e.ariaLabelledByElements ?? []).map((l) => l.innerText)].join(" ").toLowerCase().includes(name.toLowerCase())))`;

export function devtools(port) {
	async function ask(method, params = {}) {
		const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
		const page = pages.find((p) => p.type === "page");
		if (!page) throw new Error("the window has no page yet");
		const socket = new WebSocket(page.webSocketDebuggerUrl);
		try {
			return await new Promise((done, failed) => {
				setTimeout(() => failed(new Error(`${method} took too long`)), 20_000).unref();
				socket.onerror = () => failed(new Error("the debugging connection failed"));
				socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
				socket.onmessage = ({ data }) => {
					const { id, result, error } = JSON.parse(data);
					if (id !== 1) return;
					if (error || result.exceptionDetails) failed(new Error(error?.message ?? result.exceptionDetails.exception.description));
					else done(result);
				};
			});
		} finally {
			socket.close();
		}
	}
	const evaluate = async (expression) => (await ask("Runtime.evaluate", { expression, returnByValue: true })).result.value;
	const on = async (action, kind, name) => {
		const found = await evaluate(`(() => { const e = (${FIND})(${JSON.stringify(kind)}, ${JSON.stringify(name)}); e?.${action}(); return !!e })()`);
		if (!found) throw new Error(`no ${kind} "${name}" in the window`);
	};
	return {
		/** The page's words, and a line for each kind of box, as the macOS tree has. */
		text: () => evaluate(`document.body.innerText + (document.querySelector("textarea") ? "\\nAXTextArea" : "")`),
		press: (name) => on("click", "button", name),
		focus: (kind, name = "") => on("focus", kind, name),
		type: (text) => ask("Input.insertText", { text }),
		async key(name) {
			const [key, windowsVirtualKeyCode, text] = KEYS[name];
			await ask("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code: key, windowsVirtualKeyCode, text });
			await ask("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode });
		},
		picture: async () => Buffer.from((await ask("Page.captureScreenshot")).data, "base64"),
	};
}
