// The people the walkthrough tours (e2e/tour) sign in as, and the addresses they get. One list, read
// by the tours (each take mints a fresh address so it starts signed out with no history) and by
// cleanup-e2e-artifacts.mjs, which deletes those accounts afterwards. A tour that signs in as
// someone not listed here leaves its account in the shared preview database for good.
//
// The address stays readable on screen, `<first>.<last>.<up to 6 letters or digits>@example.org`;
// example.org is the domain the sign-in code carve-out accepts.

/** Every persona a tour signs in or invites, as the address's local part before the random suffix. */
const TOUR_PERSONAS = Object.freeze([
	"sam.rivera",
	"alex.moreau",
	"priya.natarajan",
	"sam.okafor",
	"jo.lindqvist",
	"ayah.stage",
]);

/** A fresh address for one take. @param {string} persona one of TOUR_PERSONAS */
export function tourEmail(persona) {
	if (!TOUR_PERSONAS.includes(persona))
		throw new Error(`tourEmail: ${JSON.stringify(persona)} is not in TOUR_PERSONAS`);
	return `${persona}.${Math.random().toString(36).slice(2, 7)}@example.org`;
}

/** @param {string} s */
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TOUR_EMAIL = new RegExp(`^(?:${TOUR_PERSONAS.map(escape).join("|")})\\.[a-z0-9]{1,6}@example\\.org$`);

/** Whether an address is one tourEmail mints. @param {string | null | undefined} email */
export function isTourEmail(email) {
	return TOUR_EMAIL.test(email ?? "");
}

/** SQL `like` patterns that select tour addresses; isTourEmail re-checks every row they return. */
export function tourEmailPatterns() {
	return TOUR_PERSONAS.map((p) => `${p}.%@example.org`);
}
