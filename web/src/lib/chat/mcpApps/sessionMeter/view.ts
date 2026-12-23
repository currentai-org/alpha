// The session meter's UI as an MCP App. Runs in the app's own frame, not in Alpha's page: it is bundled to
// one script (vite.mcpApps.ts) and served as the `ui://` resource of the built-in session-meter server
// (server/mcp/apps/meterServer.ts).
//
// It speaks MCP Apps over postMessage and reads the numbers from the host context key chatData.ts defines.
// The words, units and method are the header meter's own functions, so the two cannot drift apart.
import { m } from "$lib/paraglide/messages.js";
import { overwriteGetLocale, isLocale, baseLocale } from "$lib/paraglide/runtime.js";
import {
	energyBreakdown,
	estimateEnergyBandWh,
	estimateEnergyWh,
	formatElapsedShort,
	formatEnergy,
	formatEnergyShort,
	TYPICAL_AI_PROMPT_WH,
} from "$lib/chat/utils/energyEstimate";
import { localizedAnchor, localizedComparison, localizedElapsed } from "$lib/chat/utils/energyCopy";
import { formatWater } from "$lib/chat/utils/footprintTotals";
import { CHAT_DATA_META_KEY, type ChatData } from "../chatData";
import { connectToHost } from "../viewBridge";
import "./view.css";

type Child = Node | string | false | null | undefined;
function el(tag: string, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElement {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
	node.append(...children.filter((c): c is Node | string => !!c));
	return node;
}
const p = (cls: string, text: string, attrs: Record<string, string> = {}) => el("p", { class: cls, ...attrs }, text);
/** Widths and offsets are set through the DOM: the numbers are data, not markup. */
function sized(node: HTMLElement, style: Partial<Record<"width" | "left", number>>): HTMLElement {
	for (const [k, v] of Object.entries(style)) node.style.setProperty(k, `${v}%`);
	return node;
}

const root = el("main");
document.body.append(root);

let methodOpen = false;
let namesSwitzerland = false;
let data: Partial<ChatData> | undefined;
let ready = false;

function card(key: string, label: string, value: string, note: string): HTMLElement {
	return el(
		"div",
		{ class: "card", "data-meter": key },
		p("note", label),
		p("figure", value, { "data-value": "" }),
		p("faint", note)
	);
}

function method(energy: NonNullable<ChatData["usage.energy"]>, estimated: number): HTMLElement {
	const guessWh = estimateEnergyWh(energy.guessedTokens);
	const band = estimateEnergyBandWh(energy.guessedTokens);
	const shares = energyBreakdown();
	const parts = [
		[m.chat_energyPartCompute(), m.chat_energyPartComputeWhat(), shares.compute, "s1"],
		[m.chat_energyPartIdle(), m.chat_energyPartIdleWhat(), shares.idle, "s2"],
		[m.chat_energyPartOverhead(), m.chat_energyPartOverheadWhat(), shares.overhead, "s3"],
	] as const;
	const guessed = energy.guessedTokens > 0;
	const scale = [
		[m.chat_energyScaleSession(), energy.wh, "s1"],
		[m.chat_energyScaleTypical(), TYPICAL_AI_PROMPT_WH, "s0"],
	] as const;
	const scaleMax = Math.max(energy.wh, TYPICAL_AI_PROMPT_WH);
	const list = (title: string, mark: string, items: string[]) =>
		el("div", {}, el("h3", {}, title), ...items.map((i) => p("note", `${mark} ${i}`)));
	return el(
		"div",
		{ class: "method" },
		estimated > 0 && p("note", m.chat_methodEcologitsIntro()),
		estimated > 0 && p("note", m.chat_methodEcologitsRange()),
		guessed && p("note", m.chat_methodIntro()),
		guessed && el("h3", {}, m.chat_methodParts()),
		guessed &&
			el(
				"div",
				{
					class: "bar",
					role: "img",
					"aria-label": parts.map(([label, , share]) => `${label} ${Math.round(share * 100)}%`).join(", "),
				},
				...parts.map(([, , share, cls]) => sized(el("span", { class: cls }), { width: share * 100 }))
			),
		...(guessed
			? parts.map(([label, what, share]) => p("note", `${label} — ${what} (${Math.round(share * 100)}%)`))
			: []),
		guessed && el("h3", {}, m.chat_methodRange()),
		guessed &&
			p(
				"note",
				m.chat_methodRangeLabel({
					low: formatEnergy(band.lo),
					high: formatEnergy(band.hi),
					estimate: formatEnergy(guessWh),
				})
			),
		guessed && p("note", m.chat_methodRangeNote({ spread: Math.round(band.hi / Math.max(band.lo, 1e-9)) })),
		el("h3", {}, m.chat_methodScale()),
		...scale.map(([label, wh, cls]) =>
			el(
				"div",
				{},
				el("p", { class: "note row" }, el("span", {}, label), el("span", {}, formatEnergy(wh))),
				el("div", { class: "bar" }, sized(el("span", { class: cls }), { width: Math.max(2, (wh / scaleMax) * 100) }))
			)
		),
		el(
			"div",
			{ class: "cols" },
			list(m.chat_methodCounted(), "✓", [
				m.chat_energyCountedModel(),
				m.chat_energyCountedIdle(),
				m.chat_energyCountedCooling(),
				m.chat_energyCountedSecondOpinion(),
			]),
			list(m.chat_methodNotCounted(), "×", [
				m.chat_energyNotCountedHardware(),
				m.chat_energyNotCountedTraining(),
				m.chat_energyNotCountedSearch(),
				m.chat_energyNotCountedVoice(),
			])
		),
		guessed && p("faint", namesSwitzerland ? m.chat_methodCalibrationSwiss() : m.chat_methodCalibration())
	);
}

function render(): void {
	if (!ready) return;
	const energy = data?.["usage.energy"];
	const water = data?.["usage.water"];
	const time = data?.["usage.time"];
	const answers = data?.["usage.answers"];
	if (!data || !time || !answers) {
		root.replaceChildren(p("body", m.product_mcpAppMeterNoData(), { "data-meter-no-data": "" }));
		return;
	}
	const active = !!energy || answers.notEstimated > 0;
	const range = (low: string, high: string) => m.chat_footprintRange({ low, high });
	const out: Child[] = [
		el("h2", {}, m.chat_footprintHeading({ elapsed: localizedElapsed(time.activeMs) })),
		el(
			"div",
			{ class: "cards" },
			card(
				"energy",
				m.chat_energy(),
				energy || !active ? formatEnergyShort(energy?.wh ?? 0) : m.chat_footprintNoEstimateShort(),
				energy && answers.estimated > 0
					? range(formatEnergy(energy.minWh), formatEnergy(energy.maxWh))
					: energy || !active
						? m.chat_estimated()
						: m.chat_notEstimated()
			),
			card(
				"water",
				m.chat_water(),
				water ? formatWater((water.minL + water.maxL) / 2) : active ? m.chat_notEstimated() : "–",
				water
					? `${range(formatWater(water.minL), formatWater(water.maxL))} · ${m.chat_footprintWaterNote()}`
					: m.chat_estimated()
			),
			card("time", m.chat_timeOnline(), formatElapsedShort(time.activeMs), m.chat_thisSessionLower())
		),
	];
	if (answers.notEstimated > 0) {
		out.push(p("note", m.chat_footprintUnpriced({ count: answers.notEstimated }), { "data-meter": "unpriced" }));
	}
	if (energy) {
		const anchor = localizedAnchor(energy.wh);
		const share = energy.wh / anchor.wh;
		out.push(
			p("body", localizedComparison(energy.wh)),
			el(
				"div",
				{},
				el(
					"p",
					{ class: "note row" },
					el("span", {}, m.chat_comparedWith({ anchor: anchor.label })),
					el("span", {}, formatEnergyShort(energy.wh))
				),
				el(
					"div",
					{ class: "bar" },
					sized(el("span", { class: "s1" }), { width: Math.min(100, Math.max(0.5, share * 100)) })
				),
				el("p", { class: "faint row" }, el("span", {}, "0"), el("span", {}, `${anchor.short} (≈${anchor.wh} Wh)`)),
				p(
					"note",
					share < 0.01
						? m.chat_anchorShareTiny({ anchor: anchor.label })
						: m.chat_anchorShare({ percent: Math.round(share * 100), anchor: anchor.label })
				)
			)
		);
	}
	out.push(p("why", m.chat_footprintWhy()));
	if (energy) {
		const details = el("details", {}, el("summary", {}, m.chat_howEstimated()), method(energy, answers.estimated));
		(details as HTMLDetailsElement).open = methodOpen;
		details.addEventListener("toggle", () => (methodOpen = (details as HTMLDetailsElement).open));
		out.push(details);
	}
	// A new figure must not take the keyboard away from the one control here.
	const focused = document.activeElement?.tagName === "SUMMARY";
	root.replaceChildren(...out.filter((c): c is Node => c instanceof Node));
	if (focused) root.querySelector("summary")?.focus({ preventScroll: true });
}

connectToHost({
	name: "session-meter",
	onContext(ctx) {
		const locale = typeof ctx.locale === "string" ? ctx.locale : baseLocale;
		overwriteGetLocale(() => (isLocale(locale) ? locale : baseLocale));
		document.documentElement.lang = locale;
		data = ctx[CHAT_DATA_META_KEY] as Partial<ChatData> | undefined;
		ready = true;
		render();
	},
	onResult(result) {
		namesSwitzerland = (result.structuredContent as { namesSwitzerland?: unknown } | undefined)?.namesSwitzerland === true;
		render();
	},
});
