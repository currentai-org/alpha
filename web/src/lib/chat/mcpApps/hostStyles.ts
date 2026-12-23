// Alpha's look as the MCP Apps style variables (ext-apps 2026-01-26, "Theming"), so an app that uses them
// matches the chat in either mode and any theme. Values are read where the app sits, so they follow the
// surface it is on.

/** Spec variable to the design-system token behind it. */
const TOKENS = {
	"--color-background-primary": "--ds-surface",
	"--color-background-secondary": "--ds-surface-raised",
	"--color-background-tertiary": "--ds-tint-hover",
	"--color-background-inverse": "--ds-bg-inverse",
	"--color-background-info": "--ds-accent-1",
	"--color-background-danger": "--ds-accent-2",
	"--color-background-success": "--ds-positive",
	"--color-background-warning": "--ds-caution",
	"--color-text-primary": "--ds-fg-1",
	"--color-text-secondary": "--ds-fg-2",
	"--color-text-tertiary": "--ds-fg-3",
	"--color-text-inverse": "--ds-fg-inverse",
	"--color-text-info": "--ds-accent-1-text",
	"--color-text-danger": "--ds-accent-2-text",
	"--color-text-success": "--ds-positive-text",
	"--color-text-warning": "--ds-caution-text",
	"--color-border-primary": "--ds-line-2",
	"--color-border-secondary": "--ds-line-1",
	"--color-border-tertiary": "--ds-line-3",
	"--color-ring-primary": "--ds-focus",
	"--font-weight-normal": "--ds-weight-regular",
	"--font-weight-medium": "--ds-weight-medium",
	"--font-weight-semibold": "--ds-weight-semibold",
	"--font-weight-bold": "--ds-weight-bold",
	"--font-text-xs-size": "--ds-text-micro",
	"--font-text-sm-size": "--ds-text-small",
	"--font-text-md-size": "--ds-text-body",
	"--font-heading-sm-size": "--ds-text-subhead",
	"--font-heading-md-size": "--ds-text-heading",
	"--border-radius-sm": "--ds-radius-sharp",
	"--border-radius-md": "--ds-radius-card",
	"--border-radius-lg": "--ds-radius-popup",
	"--border-radius-full": "--ds-radius-pill",
	"--border-width-regular": "--ds-border-hairline",
} as const;

export type HostStyleVariables = Partial<Record<keyof typeof TOKENS | "--font-sans" | "--font-mono", string>>;

export function hostLook(at: HTMLElement): { theme: "light" | "dark"; variables: HostStyleVariables } {
	const style = getComputedStyle(at);
	const variables: HostStyleVariables = {
		// A plugin's app is offered no font of Alpha's, so its families are the system's.
		"--font-sans": "system-ui, sans-serif",
		"--font-mono": "ui-monospace, monospace",
	};
	for (const [name, token] of Object.entries(TOKENS)) {
		const value = style.getPropertyValue(token).trim();
		if (value) variables[name as keyof typeof TOKENS] = value;
	}
	const scheme = style.colorScheme;
	const system = matchMedia("(prefers-color-scheme: dark)").matches;
	const dark = scheme.includes("dark") && (!scheme.includes("light") || system);
	return { theme: dark ? "dark" : "light", variables };
}

/** Host context key for `houseType`. Ours, and sent only to the apps built into Alpha. */
export const HOUSE_TYPE_KEY = "org.aipotluck.alpha/type";

/** The theme's type choices MCP Apps has no variable for. Names and measures, not font files: an app that wants
 *  the faces carries them itself (sessionMeter/view.css). */
const TYPE_TOKENS = [
	"--ds-font-sans",
	"--ds-font-mono",
	"--ds-ui-font",
	"--ds-ui-case",
	"--ds-tracking-tight",
	"--ds-tracking-label",
	"--ds-tracking-wide",
	"--ds-leading-micro",
	"--ds-leading-small",
	"--ds-leading-body",
	"--ds-leading-subhead",
	"--ds-leading-heading",
] as const;

export function houseType(at: HTMLElement): Record<string, string> {
	const style = getComputedStyle(at);
	return Object.fromEntries(TYPE_TOKENS.map((t) => [t, style.getPropertyValue(t).trim()]).filter(([, v]) => v));
}
