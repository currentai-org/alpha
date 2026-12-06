// Where an approval card sits in an answer: at the point in the text where the turn stopped to ask.
// The card's place is its AgentConfirm update's place among the message's updates, so it holds live and
// after a reload, and for a long task that parks on the card and writes on after it (the resumed turn
// streams into the same message). This module re-places cards when the final text replaces the streamed
// text, which only happens when a server guard rewrote the answer.

export type CardMark = { confirmId: string; at: number };
export type TextOrCard = { type: "text"; content: string } | { type: "confirm"; confirmId: string };

// A guard that rewrote the text moves later characters, so a card's offset can land inside a word; it moves
// on to the end of that word rather than splitting it.
function wordEnd(text: string, at: number): number {
	let i = Math.min(Math.max(at, 0), text.length);
	while (i > 0 && i < text.length && /\S/.test(text[i - 1]) && /\S/.test(text[i])) i++;
	return i;
}

// The text, cut at each card's offset, with the card between the two pieces.
export function placeCards(text: string, cards: CardMark[]): TextOrCard[] {
	const out: TextOrCard[] = [];
	let from = 0;
	for (const card of [...cards].sort((a, b) => a.at - b.at)) {
		const cut = Math.max(wordEnd(text, card.at), from);
		if (cut > from) out.push({ type: "text", content: text.slice(from, cut) });
		out.push({ type: "confirm", confirmId: card.confirmId });
		from = cut;
	}
	if (from < text.length) out.push({ type: "text", content: text.slice(from) });
	return out;
}

// Each card's offset in the text of a list of pieces.
export function cardMarks(pieces: readonly { type: string; content?: string; confirmId?: string }[]): CardMark[] {
	const marks: CardMark[] = [];
	let at = 0;
	for (const p of pieces) {
		if (p.type === "text") at += p.content?.length ?? 0;
		else if (p.type === "confirm" && p.confirmId) marks.push({ confirmId: p.confirmId, at });
	}
	return marks;
}
