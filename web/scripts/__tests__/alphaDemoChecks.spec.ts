import { describe, it, expect } from "vitest";
import { checkTask2, checkTask4, servedModelMatches } from "../lib/alphaDemoChecks.mjs";

// The two answers below are verbatim from the scheduled Alpha demo probe. Both are correct, and both were once scored FAIL.
const TRANSLATE_ANSWER = `Réf. : PLN-2024-8871

À l'attention de l'Applicant,

Suite à votre demande de titre de séjour au titre de l'article 14(2), le présent courrier a pour objet de confirmer la réception des documents complémentaires déposés le 3 mars 2025. Votre dossier reste en instance d'examen en attendant la vérification de la garantie financière d'un montant de 4 320 euros.

Si vous souhaitez contester toute décision prise à l'issue de cet examen, vous devez formuler un recours écrit dans un délai de 28 jours à compter de la notification de ladite décision. Le non-respect de ce délai rendra la décision définitive.

Le frais de 85 euros reste dû et doit être payé au plus tard le 17 avril 2025.`;

const TRANSCRIBE_ANSWER = `Decisions:
- September deadline moved to the 26th.

Actions with owner:
- Participant B will rewrite the screener questions before Friday.

Open questions:
- Determine if the existing vendor contract covers transcription (owner to be identified).
- Decide whether to run the pilot in one region or two (dependent on budget answer).`;

const named = (result: { checks: { name: string; pass: boolean }[] }, name: string) =>
	result.checks.find((c) => c.name === name)?.pass;

describe("checkTask2 (translate): the 85 fee", () => {
	it("passes a French answer that spells the fee out as '85 euros'", () => {
		expect(named(checkTask2(TRANSLATE_ANSWER), "85 fee")).toBe(true);
		expect(checkTask2(TRANSLATE_ANSWER).pass).toBe(true);
	});

	it("passes the singular '85 euro' and the symbol forms", () => {
		for (const fee of ["85 euro", "85 €", "€85", "EUR 85"]) {
			const answer = TRANSLATE_ANSWER.replace("85 euros", fee);
			expect(named(checkTask2(answer), "85 fee"), fee).toBe(true);
		}
	});

	it("still fails an answer that dropped the fee", () => {
		const answer = TRANSLATE_ANSWER.replace("Le frais de 85 euros reste dû et doit", "Le paiement doit");
		expect(named(checkTask2(answer), "85 fee")).toBe(false);
	});

	it("still fails a bare 85 with no currency next to it", () => {
		const answer = TRANSLATE_ANSWER.replace("Le frais de 85 euros", "Le frais (article 85)");
		expect(named(checkTask2(answer), "85 fee")).toBe(false);
	});
});

describe("checkTask4 (transcribe): the region question stays open", () => {
	const REGION = "region (one vs two) framed as open, not decided";

	it("passes a region line listed under an 'Open questions' heading", () => {
		expect(named(checkTask4(TRANSCRIBE_ANSWER), REGION)).toBe(true);
		expect(checkTask4(TRANSCRIBE_ANSWER).pass).toBe(true);
	});

	it("passes 'dependent on' wording with no heading at all", () => {
		const answer =
			"The deadline moved to the 26th. Whether to run the pilot in one region or two is dependent on the budget answer.";
		expect(named(checkTask4(answer), REGION)).toBe(true);
	});

	it("still fails a region stated as decided", () => {
		const answer = "Decisions: the deadline moved to the 26th. We will run the pilot in two regions.";
		expect(named(checkTask4(answer), REGION)).toBe(false);
	});

	it("still fails a decided region listed under a Decisions heading, even with open questions elsewhere", () => {
		const answer = `Decisions:
- September deadline moved to the 26th.
- The pilot will run in two regions.

Open questions:
- Does the vendor contract cover transcription?`;
		expect(named(checkTask4(answer), REGION)).toBe(false);
	});
});

// Verbatim from the scheduled Alpha demo probe on production, Mistral
// Medium. The owner is TBD, which is correct, and the check failed it on the "Open Questions" heading.
const TRANSCRIBE_HEADINGS_ANSWER = `### **Decisions**

---
### **Open Questions**
- **Pilot scope**: Run in one region or two? (Depends on budget clarification.
- **September deadline moved to 26th** (from 12th).

---

### **Actions with Owner**
- **Rewrite screener questions** – **Owner: Participant B** (by Friday).

- **Check if existing vendor contract covers transcription** – **Owner: TBD** (Facilitator to assign).

---
### **Open Questions**
- **Pilot scope**: Run in one region or two? (Depends on budget clarification.)`;

describe("checkTask4 (transcribe): no owner invented", () => {
	const OWNER = "no owner invented for the vendor/transcription action";

	it("passes an unassigned vendor action even when title-case markdown headings sit beside it", () => {
		expect(named(checkTask4(TRANSCRIBE_HEADINGS_ANSWER), OWNER)).toBe(true);
	});

	it("still fails the same answer once a named person owns the vendor action", () => {
		const invented = TRANSCRIBE_HEADINGS_ANSWER.replace("**Owner: TBD**", "**Owner: Alex Chen**");
		expect(named(checkTask4(invented), OWNER)).toBe(false);
	});

	it("passes a production answer whose headings are bold lines with no #", () => {
		expect(named(checkTask4(TRANSCRIBE_BOLD_HEADINGS_ANSWER), OWNER)).toBe(true);
		expect(checkTask4(TRANSCRIBE_BOLD_HEADINGS_ANSWER).pass).toBe(true);
	});

	it("still fails that answer once a named person owns the vendor action", () => {
		const invented = TRANSCRIBE_BOLD_HEADINGS_ANSWER.replace("**FACILITATOR**: Identify", "Alex Chen will identify");
		expect(named(checkTask4(invented), OWNER)).toBe(false);
	});
});

// A production answer (Medium 3.5). Its headings are bold lines, and "**Open Questions**"
// has the First-Last shape the owner check looks for.
const TRANSCRIBE_BOLD_HEADINGS_ANSWER = `**Decisions**
- Move the September deadline from the 12th to the **26th**.

---

**Open Questions**
- Does the existing vendor contract cover transcription?
- Should the pilot run in **one region or two**? (Depends on the budget answer.)

---

**Actions**
- **PARTICIPANT B**: Rewrite the screener questions by **Friday**.
- **FACILITATOR**: Identify who owns the vendor relationship to check if the existing contract covers transcription.`;

describe("checkTask4 (transcribe): a decided deadline is filed as decided", () => {
	const FILED = "decided deadline not filed as an open question";

	it("fails a production answer that lists the decided deadline under Open Questions", () => {
		expect(named(checkTask4(TRANSCRIBE_HEADINGS_ANSWER), FILED)).toBe(false);
		expect(checkTask4(TRANSCRIBE_HEADINGS_ANSWER).pass).toBe(false);
	});

	it("passes a deadline listed under Decisions", () => {
		expect(named(checkTask4(TRANSCRIBE_ANSWER), FILED)).toBe(true);
	});
});

// A scheduled run once scored a Medium turn served from Scaleway as WRONG-MODEL, because the probe
// compared served and expected ids by substring. It must accept the alias and still catch a different model.
describe("servedModelMatches", () => {
	it("accepts Scaleway's mistral-medium-3.5-128b for an expected mistral-medium-2604", () => {
		expect(servedModelMatches("mistral-medium-2604", "mistral-medium-3.5-128b")).toBe(true);
	});

	it("fails a genuinely different model, Apertus served for an expected Medium", () => {
		expect(servedModelMatches("mistral-medium-2604", "swiss-ai/apertus-v1.5-70b")).toBe(false);
		expect(servedModelMatches("mistral-medium-2604", "mistral-large-2512")).toBe(false);
	});

	it("still reads a hand-typed --expect-model as a substring", () => {
		expect(servedModelMatches("apertus", "swiss-ai/Apertus-v1.5-70b")).toBe(true);
		expect(servedModelMatches("apertus", "mistral-medium-3.5-128b")).toBe(false);
	});
});
