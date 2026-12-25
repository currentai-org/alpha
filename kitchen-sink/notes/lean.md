# Lean and formal proofs

Status: notes, not a plan of record. Exploring where Lean fits in the Kitchen Sink.

## The idea

Use Lean, with an agent that repairs failed proofs, as a cheap and exact filter on small models that
compose: typed interfaces with valid domains, and state machines. It runs before the expensive tests
(nightly conformance, pairwise runs), so a block or profile that is wrong by construction never costs a
GPU hour.

Proofs are building blocks too. A proved lemma about one block's interface is cached and reused by every
profile that includes the block, the same way the Sink caches integration work.

Background, as reported to us and not yet checked here: Lean verification is spreading beyond pure
maths into systems, law and physics, and Lean experiments on complex state machine proofs are catching
error states at their root cause rather than at a failing test.

## Where it fits, and where it does not

| Fits                                                           | Does not fit                                  |
| -------------------------------------------------------------- | --------------------------------------------- |
| Profile resolution: flag states, `requires`, shared flags      | Whether a model's answers are good             |
| A block's lifecycle: candidate, seed, evicted; off, dark, on    | Whether an upstream image is malicious         |
| Typed interfaces: an adapter's declared inputs and valid ranges | Throughput, latency, cost                      |
| Release invariants: every block licensed, pinned, checked      | Anything that needs the real service running   |

The left column is small, discrete and closed. The right column stays with the conformance tests and
the first test's benchmarks.

## Ordering

1. Schema check (zod, exists).
2. Lean: the model of the profile and its blocks satisfies the invariants below. Seconds, no services.
3. Conformance: off, dark, on, pairwise, rollback. Real services, minutes to hours.
4. The first test's benchmarks. Days.

Each stage is cheaper than the next and stops what it can.

## First experiment: dark means ready

**Claim to prove.** If a profile resolves with no errors, switching any one `dark` block to `on` also
resolves with no errors. This is what the PRD means by dark: "built and tested, deployed but not served.
Ready for a staged rollout."

**It was false when first checked.** `resolveProfile` checked `requires` and shared flags only for served
blocks, so a dark block passed with problems that appeared only when it was promoted. Run against the
resolver of 2026-12-09:

| Profile                                              | As written | `a.x` switched to on                      |
| ---------------------------------------------------- | ---------- | ----------------------------------------- |
| `a.x: dark` requires `a.y`, `a.y: off`               | no errors  | `a.x: needs a.y served, but it is off`    |
| `a.x: dark`, `a.y: off`, both bound to Alpha flag `f` | no errors  | `flag f: served by a.x but held back by a.y` |

The unit tests passed because each checks one rule in one state. The property is about a transition
between states, which is where a proof finds what example tests miss.

**Fixed in `resolve.ts` on 2026-12-24, with a stricter rule than first guessed.** The guess was that a dark
block's `requires` must be at least dark, and that a dark block may not share a flag with an off block.
That still fails when blocks are dark together, because only one is switched on at a time:

| Profile                                                | `a.x` switched to on                          |
| ------------------------------------------------------ | --------------------------------------------- |
| `a.x: dark` requires `a.y`, `a.y: dark`                | `a.x: needs a.y served, but it is dark`       |
| `a.x: dark`, `a.y: dark`, both bound to Alpha flag `f` | `flag f: served by a.x but held back by a.y`  |

The rule now: a dark block's `requires` must be served, and a dark block may not share a flag with any
other dark or off block. A unit test checks the claim over every three-block profile on two flags, at most
one flag per block. That is a bounded check, not a proof.

**The experiment.**

1. Model `FlagState`, `Block` (flags, required env, requires, status) and `resolve` in Lean 4, about
   150 lines, no Mathlib beyond finite sets.
2. State the theorems:
   - *promotion*: no errors, and block `b` dark, implies no errors with `b` on;
   - *dark never serves*: no errors, and `b` dark or off with a flag, implies none of `b`'s flags is `+`;
   - *closure*: no errors implies every served block's `requires` are served, transitively;
   - *order-independence*: the `ALPHA_FLAGS` output does not depend on the profile's key order.
3. Let an agent attempt each proof and repair it. *promotion* should fail and the counterexample should
   name the missing check, when run against the rule as it stood on 2026-12-09. Then prove it for the
   rule in `resolve.ts` now.
4. Keep the TypeScript and Lean models in step with a differential test: random profiles through both,
   same answers.

**What it would catch.** Rollouts that fail at the moment of promotion, which is the worst time: a
staged rollout's whole purpose is that flipping the switch is safe. It also gives *off* an honest type.
For a block with no Alpha flag, the resolver can only warn that off is unenforced, and a proof of "off
never serves" cannot go through for those blocks. That is the six flagless seed blocks, stated as a
theorem that fails instead of a warning that scrolls past.

**Cost.** A day or two for someone who knows Lean, or an agent loop with a person reviewing the
theorem statements. The statements are the part that needs a person: a proof of the wrong claim is
worthless.

**Success.** The *promotion* counterexample is found by the prover without being told, the fixed
resolver is proved, and the proof runs in CI in under a minute.

## Later candidates

- The block lifecycle: candidate to seed to evicted, and which transitions a release may contain.
- Adapter interfaces: a block declares its input domain (sample rates for ASR, context length for a
  model), and the prover checks that two blocks wired together agree.
- Release invariants, once release files exist.
