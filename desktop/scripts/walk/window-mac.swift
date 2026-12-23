// Uses another program's window the way a person does, through macOS's accessibility interface, because
// WKWebView has no debugging port to drive. scripts/walk/mac.mjs compiles and calls it.
//
//   window-mac <pid> tree
//   window-mac <pid> press <button name>
//   window-mac <pid> focus <button|field|secret|area> [name]
//   window-mac <pid> type <text>
//   window-mac <pid> key <down|end|return|quit>
//   window-mac <pid> close
import AppKit
import ApplicationServices

func fail(_ text: String) -> Never {
	FileHandle.standardError.write((text + "\n").data(using: .utf8)!)
	exit(1)
}

let args = CommandLine.arguments
guard args.count >= 3, let pid = pid_t(args[1]) else { fail("usage: window-mac <pid> <command> [...]") }
guard AXIsProcessTrusted() else { fail("macOS does not let this process use accessibility") }
let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 10)

func value(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
	var out: CFTypeRef?
	return AXUIElementCopyAttributeValue(element, name as CFString, &out) == .success ? out : nil
}
func text(_ element: AXUIElement, _ name: String) -> String { (value(element, name) as? String) ?? "" }
func children(_ element: AXUIElement) -> [AXUIElement] { (value(element, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func words(_ element: AXUIElement) -> String {
	([text(element, kAXTitleAttribute), text(element, kAXDescriptionAttribute), text(element, kAXValueAttribute)]
		+ children(element).map(words)).filter { !$0.isEmpty }.joined(separator: " ")
}

func visit(_ element: AXUIElement, _ depth: Int = 0, _ see: (AXUIElement, Int) -> Bool) -> AXUIElement? {
	if see(element, depth) { return element }
	guard depth < 60 else { return nil }
	for child in children(element) {
		if let found = visit(child, depth + 1, see) { return found }
	}
	return nil
}

func windows() -> [AXUIElement] { (value(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] }
func find(_ see: (AXUIElement, Int) -> Bool) -> AXUIElement? {
	for window in windows() {
		if let found = visit(window, 0, see) { return found }
	}
	return nil
}

func isKind(_ element: AXUIElement, _ kind: String) -> Bool {
	let role = text(element, kAXRoleAttribute), secret = text(element, kAXSubroleAttribute) == "AXSecureTextField"
	switch kind {
	case "button": return ["AXButton", "AXPopUpButton", "AXComboBox", "AXMenuButton"].contains(role)
	case "field": return role == "AXTextField" && !secret
	case "secret": return secret
	case "area": return role == "AXTextArea"
	default: fail("no such kind: \(kind)")
	}
}
func named(_ kind: String, _ name: String) -> AXUIElement {
	guard let found = find({ element, _ in isKind(element, kind) && (name.isEmpty || words(element).localizedCaseInsensitiveContains(name)) }) else {
		fail("no \(kind) \"\(name)\" in the window")
	}
	return found
}

func bringForward() {
	guard let running = NSRunningApplication(processIdentifier: pid) else { fail("no program \(pid)") }
	running.activate(options: [.activateAllWindows])
	usleep(200_000)
}
func send(_ code: CGKeyCode, flags: CGEventFlags = [], typing: [UniChar]? = nil) {
	for down in [true, false] {
		guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { fail("no key event") }
		event.flags = flags
		if let typing { event.keyboardSetUnicodeString(stringLength: typing.count, unicodeString: typing) }
		event.post(tap: .cghidEventTap)
		usleep(15_000)
	}
}

let rest = args.dropFirst(3).map { $0 }
switch args[2] {
case "tree":
	for window in windows() {
		_ = visit(window) { element, depth in
			let shown = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute]
				.map { text(element, $0) }.filter { !$0.isEmpty }.joined(separator: " | ")
			print(String(repeating: " ", count: depth) + shown)
			return false
		}
	}
case "press":
	let result = AXUIElementPerformAction(named("button", rest[0]), kAXPressAction as CFString)
	if result != .success { fail("pressing \"\(rest[0])\" gave \(result.rawValue)") }
case "focus":
	bringForward()
	let result = AXUIElementSetAttributeValue(named(rest[0], rest.count > 1 ? rest[1] : ""), kAXFocusedAttribute as CFString, kCFBooleanTrue)
	if result != .success { fail("focusing gave \(result.rawValue)") }
case "type":
	for character in rest[0] { send(0, typing: Array(String(character).utf16)) }
case "key":
	let codes: [String: CGKeyCode] = ["down": 125, "end": 119, "return": 36, "quit": 12]
	guard let code = codes[rest[0]] else { fail("no such key: \(rest[0])") }
	if rest[0] == "quit" { bringForward() }
	send(code, flags: rest[0] == "quit" ? .maskCommand : [])
case "close":
	guard let button = find({ element, _ in text(element, kAXSubroleAttribute) == "AXCloseButton" }) else { fail("no close button") }
	_ = AXUIElementPerformAction(button, kAXPressAction as CFString)
default: fail("no such command: \(args[2])")
}
