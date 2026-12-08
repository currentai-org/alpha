/**
 * The boxes deploy/setup.sh offers, read from the same manifest (deploy/features.json), each marked with
 * what this deployment chose. setup.sh writes its choices to ALPHA_PLACEMENTS (`chat=mistral,db=bundled,
 * search=off,…`). A deployment set up another way has no such line, and every box then reads "not
 * recorded". Nothing is inferred from other variables.
 */
import manifest from "../../../../../deploy/features.json";

type Placement = { id: string; where: string; what: string; contract: string; data: string };
type Feature = { id: string; name: string; required?: boolean; off: string; placements: Placement[] };

export type FeatureBox = {
	id: string;
	name: string;
	/** The chosen placement, null when the piece is off or nothing was recorded. */
	chosen: (Placement & { reachedBy: string; addByUrl: boolean }) | null;
	state: "on" | "off" | "not recorded";
	off: string;
	choices: { id: string; what: string; reachedBy: string }[];
};

const contracts = manifest.contracts as unknown as Record<string, string>;
/** The contracts an admin can add more of by URL (features.json, "about"). */
const ADD_BY_URL = new Set(["mcp", "skill", "v1"]);

/** Parse ALPHA_PLACEMENTS into piece → placement id ("off" included). Unknown pieces are dropped. */
export function parsePlacements(raw: string | undefined): Map<string, string> | null {
	if (!raw?.trim()) return null;
	const out = new Map<string, string>();
	for (const pair of raw.split(",")) {
		const [piece, choice] = pair.split("=").map((s) => s.trim());
		if (piece && choice) out.set(piece, choice);
	}
	return out;
}

export function featureBoxes(raw: string | undefined): FeatureBox[] {
	const placed = parsePlacements(raw);
	return (manifest.features as unknown as Feature[]).map((f) => {
		const choiceId = placed?.get(f.id);
		const p = choiceId ? f.placements.find((x) => x.id === choiceId) : undefined;
		const state = choiceId === undefined ? "not recorded" : p ? "on" : "off";
		const box: FeatureBox = {
			id: f.id,
			name: f.name,
			state,
			off: f.off,
			chosen: p ? { ...p, reachedBy: contracts[p.contract], addByUrl: ADD_BY_URL.has(p.contract) } : null,
			choices: f.placements.map((x) => ({ id: x.id, what: x.what, reachedBy: contracts[x.contract] })),
		};
		return box;
	});
}
