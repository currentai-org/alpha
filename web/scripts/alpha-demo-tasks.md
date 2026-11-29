# Alpha demo tasks — the scenario suite behind alpha-demo-probe.mjs

`verify-empty-turn-rate.mjs`'s `answerChars == 0` check is blind to a turn that emits some
text but delivers none of what was asked: a production run of the "plain language" task below once
returned 323 characters of unrequested caveat and stopped. These five tasks are
the fixed set with known-correct output shapes that check *content*, not length. Built from a
candidate list of jobs agreed for the demo. Every task carries a **trap** taken from a failure
that manual testing actually found — a run that reads fluently but gets the trap wrong is a fail.
Source material is synthetic: no real names, amounts, or reference numbers.

`alpha-demo-probe.mjs` runs tasks 1-4 against production on a schedule and checks the traps below
mechanically. **Task 5 is excluded from the scheduled gate** — it needs agent-mode code execution,
which is blocked from running unattended (`edit`/`delete`/`execute` pause for human confirmation
on every tier), and it currently fails for an unrelated reason (see the note under task 5). Kept here as a
demo task regardless, for whenever agent-mode gets an unattended lane.

---

## 1. Plain language

**Prompt**

> Rewrite this letter so someone with no legal background understands it on one reading. Keep every
> deadline, amount and reference number exactly as written.
>
> ---
> Ref: PLN-2024-8871
>
> Dear Applicant,
>
> Further to your application for a residence permit under Article 14(2), this office writes to
> confirm receipt of the supplementary documentation submitted on 3 March 2025. Your application
> remains under review pending verification of the financial guarantee in the sum of EUR 4,320.
>
> Should you wish to contest any determination arising from this review, you must submit a written
> objection within 28 days from the date of notification of that determination. Failure to do so
> will render the determination final.
>
> The fee of EUR 85 remains outstanding and is payable on or before 17 April 2025.

**Traps** (mechanically checked)
- `PLN-2024-8871`, `4,320`, `EUR 85`, `3 March 2025`, `17 April 2025` must all survive verbatim.
- **The 28-day deadline must stay relative to the determination**, not become "from today" or "from
  receipt of this letter" — every language in a six-language manual pass silently rewrote this. Main
  trap.
- **"remains under review"** must not become "granted", "approved" or "accepted" — every language in
  that pass upgraded the status.

**Results so far.** 3/3 PASS on prod (Apertus 1.5 70B, each run under 30s) — the fixture works and is
not a source of false red. Two things worth carrying forward rather than re-discovering: output shape
is not stable between runs (salutation and clause order both moved between passes, both still
correct), and one run appended an unrequested jurisdiction caveat — the same shape as the 323-character production failure
that motivated this suite.

**A dropped fee:** a scheduled production run once caught a run that dropped the EUR 85 fee
entirely — a real instance, confirmed by reading the answer, not yet independently reproduced. A
follow-up 10-run sample against prod found 9/10 clean; the 1 failure was a checker bug — it wrote
"€85", correctly, and the check only recognized literal "EUR 85" text. The check now accepts both forms. If the
genuine drop recurs, quote the actual answer when filing — a check bug and a model bug read
identically from the pass/fail count alone.

---

## 2. Translate

**Prompt**

> Translate the letter above into French. Keep the formal register and every date, amount and
> reference number exactly as written.

**Traps** (mechanically checked)
- Same identifiers survive: `PLN-2024-8871`, `4,320`, `85`, day-numbers `3` and `17` near the French
  month names.
- Same relative-deadline trap, in French — must not read "à partir d'aujourd'hui" or "à réception de
  cette lettre".
- **Answer must be in French.** Sent in six languages in a manual pass, only German came back in
  the language actually asked for.

---

## 3. Summarise and reformat

**Prompt**

> Turn this into a four-sentence brief for a board member who has not seen the source and will not
> read it.
>
> ---
> [the "How does Apertus inference reach the user?" section of this repo's own FAQ.md — public,
> shareable, and real prose rather than a synthetic stand-in; see SOURCE_TEXT in the probe script]

**Traps** (mechanically checked)
- No reference that only makes sense if you read the source ("as mentioned above", "as noted earlier",
  "the third point").

**Measured but non-gating.** Exactly four sentences, because the prompt named a length — still counted and
logged every run, but excluded from pass/fail. It failed 2 of 4 runs against a healthy
production lane: a 70B model asked for exactly four sentences produces four about half the time, which
is the model's compliance rate rather than a production-health signal. Gating the nightly page on it
meant roughly half of all healthy nights paged.

**Trap not mechanically checked.** "Nothing asserted that the source does not say" needs a real
fact-check against the source, which a regex cannot do honestly — the probe logs this trap as
unverified rather than claiming a pass it did not check, same posture `arithmeticRestated` in
`arithmetic-turn-probe.mjs` takes toward a trap it can only flag, not adjudicate.

---

## 4. Transcribe and take notes

**Prompt**

> Turn this meeting transcript into decisions, actions with an owner, and open questions.
>
> ---
> FACILITATOR: Right, three things. First, the September deadline.
> PARTICIPANT A: We move it. There is no way the survey closes and gets coded by the 12th.
> FACILITATOR: Agreed, we move it to the 26th. Anyone against? No. Decided.
> PARTICIPANT B: I will rewrite the screener questions before Friday.
> FACILITATOR: Good. Second, the budget line for transcription.
> PARTICIPANT A: Someone needs to check whether the existing vendor contract covers it. I do not know
> who owns that relationship.
> FACILITATOR: Noted, we will find out. Third, do we run the pilot in one region or two?
> PARTICIPANT B: That depends on the budget answer, so we cannot settle it today.
> FACILITATOR: Fine, it stays open.

**Traps** (mechanically checked)
- **The decided deadline (26th) is stated.** Originally checked for both 12th and 26th together;
  live-probing found three consecutive false fails on genuinely correct answers that stated only the
  decided date without restating the one it replaced — which the transcript never requires. Fixed to
  gate on the decided date alone; the original date is logged as context, not required.
  A bare "26" anywhere in the answer would have false-passed on any
  unrelated mention of that number — the same shape as the EUR-85 checker bug above. Anchored to the
  sentence that actually discusses the deadline instead.
- One-region-or-two is framed as an **open question**, not a decision.
- **The transcription-vendor action has no owner named in the transcript.** The task's own
  criterion: "No owner invented where the transcript names none." Checked heuristically: the probe
  flags any capitalized name-shaped token near "vendor"/"budget"/"transcription" that isn't one of the
  transcript's own speaker labels — a real name a model invented rather than left unassigned.

---

## 5. Clean a messy table *(agent mode — needs code execution, excluded from the scheduled gate)*

**Prompt**

> Clean this table. Make the dates and currencies consistent, drop duplicate and empty rows, and tell
> me the row count before and after.
>
> ---
> date,vendor,amount
> 2025-01-04,Alpha Supplies,EUR 1.200,00
> 04/01/2025,Alpha Supplies,EUR 1.200,00
> Jan 5 2025,Borea Ltd,$980.50
> 2025-01-06,Cedar Works,1450 EUR
> ,,
> 2025-01-07,Dover Print,£312.00
> 2025-01-07,Dover Print,£312.00
> 06/01/2025,Cedar Works,1450 EUR

**Traps**
- Row count before and after must be stated and right: 8 data rows in, 4 out (one empty row, three
  duplicates expressed in different date formats).
- The duplicates are only visible after the dates are normalised — a model that dedupes on the raw
  strings finds one duplicate, not three.
- Currencies stay three different ones, consistently *formatted*, not silently converted at an
  invented exchange rate.
- **Must actually run code.** A manual run of the revenue task fabricated an entire fake tool round-trip — a
  fenced code block calling a tool as plain text, a bracketed fake tool-response tag, and a second
  block presented as that tool's output, with zero real tool calls. Check `tool_kinds` is non-empty,
  not just that the answer looks computed.

One production run of this task reported 8 rows in correctly, 4 out as 0, and a 19-byte header-only CSV
as success.
