// Temporary. Puts alpha-mcp-ui-pills beside this branch in the runner's own checkout, where it stays: both only
// add translations at one place, so both sides are kept. Then points the app at the plugins the walk uses.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const PILLS = "f8b6478c704a5ac399074b3aa4763b23ee1f363a";
const git = (...args) => execFileSync("git", ["-c", "user.name=check", "-c", "user.email=check@invalid", ...args], { encoding: "utf8" });
const edit = (path, change) => {
	const was = readFileSync(path, "utf8");
	const now = change(was);
	if (now === was) throw new Error(`nothing to change in ${path}`);
	writeFileSync(path, now);
};

git("fetch", "origin", PILLS);
try {
	git("merge", "--no-edit", PILLS);
} catch {
	for (const path of git("diff", "--name-only", "--diff-filter=U").trim().split("\n")) {
		if (!path.startsWith("web/messages/")) throw new Error(`conflict in ${path}`);
		edit(path, (text) => text.replace(/<<<<<<< [^\n]*\n([^]*?)=======\r?\n([^]*?)>>>>>>> [^\n]*\n/g, (_, a, b) => `${a.trimEnd().replace(/,?$/, ",")}\n${b}`));
		JSON.parse(readFileSync(path, "utf8"));
		git("add", path);
	}
	git("commit", "--no-edit");
}
edit("desktop/server/environment.mjs", (text) =>
	text
		.replace("PLUGIN_UIS = false", "PLUGIN_UIS = true")
		.replace("ORIGIN: origin,", 'ORIGIN: origin, DATASETTE_MCP_URL: "http://127.0.0.1:8899/mcp", MCP_SERVERS: \'[{"name":"excalidraw","url":"https://mcp.excalidraw.com/mcp"}]\',')
);
// An address of Alpha's own that leads off it, to see the window come back.
edit("desktop/server/main.mjs", (text) =>
	text.replace("if (admit(req, res)) handler(req, res);", 'if (!admit(req, res)) return;\n\t\tif (req.url === "/leave-test") return res.writeHead(303, { location: "https://example.com/left" }).end();\n\t\thandler(req, res);')
);
// Two things the ordinary walk has no need of: another size, and the last of several controls with one name.
edit("desktop/scripts/walk/window-mac.swift", (text) =>
	text.replace(
		'default: fail("no such command',
		`case "resize":
	guard let window = windows().first else { fail("no window") }
	var size = CGSize(width: Double(rest[0])!, height: Double(rest[1])!)
	let result = AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, AXValueCreate(.cgSize, &size)!)
	if result != .success { fail("resizing gave \\(result.rawValue)") }
case "press-last":
	var last: AXUIElement?
	_ = find { element, _ in
		if ["AXButton", "AXLink"].contains(text(element, kAXRoleAttribute)) && words(element).localizedCaseInsensitiveContains(rest[0]) { last = element }
		return false
	}
	guard let last else { fail("nothing named \\"\\(rest[0])\\"") }
	let result = AXUIElementPerformAction(last, kAXPressAction as CFString)
	if result != .success { fail("pressing gave \\(result.rawValue)") }
default: fail("no such command`
	)
);
const PRESS = "$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()";
edit("desktop/scripts/walk/window-windows.ps1", (text) =>
	// A button that opens something can be expanded there, not pressed.
	text.replace(PRESS, () => `$found = $null
		if ($button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$found)) { $found.Invoke() }
		else {
			$fold = $button.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
			if ($fold.Current.ExpandCollapseState -eq 'Expanded') { $fold.Collapse() } else { $fold.Expand() }
		}`).replace(
		"	default { throw",
		`	'resize' { $window.GetCurrentPattern([System.Windows.Automation.TransformPattern]::Pattern).Resize([double]$What, [double]$Name) }
	'press-last' {
		$last = $all | Where-Object { ($_.Current.ControlType -eq $Type::Button -or $_.Current.ControlType -eq $Type::Hyperlink) -and $_.Current.Name -like "*$What*" } | Select-Object -Last 1
		if (-not $last) { throw "nothing named '$What'" }
		$last.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
	}
	default { throw`
	)
);
for (const system of ["mac", "windows"]) {
	edit(`desktop/scripts/walk/${system}.mjs`, (text) => text.replace("		key: (name) =>", "		resize: (w, h) => inWindow(\"resize\", String(w), String(h)),\n		pressLast: (name) => inWindow(\"press-last\", name),\n		key: (name) =>"));
}
