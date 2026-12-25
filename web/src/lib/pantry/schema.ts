// The Pantry flag schema: what a block is, and what a deployment says about each block.
// pantry/spec/flag-schema.md is the prose version of this file; change both together.
//
// A block id names a slot and a project (`speech.tts`). It is not a PostHog key: PostHog rejects dots.
// A block reaches Alpha through `alpha.flags`, keys that already exist in flagKeys.ts, so the Pantry adds
// no second flag system. It decides which of Alpha's flags go on, and checks the block can run.

import { z } from 'zod';

/** `slot.name`, lowercase, one dot. */
export const BLOCK_ID = /^[a-z][a-z0-9]*\.[a-z0-9][a-z0-9-]*$/;

/**
 * The four states in the PRD (section 5, "Flag states").
 * - off: not available in this deployment.
 * - dark: built, deployed and tested, but not served.
 * - on: served.
 * - default: on, and on for new deployments made from this profile.
 */
export const FlagState = z.enum(['off', 'dark', 'on', 'default']);
export type FlagState = z.infer<typeof FlagState>;

/** Where a block is in its life. `evicted` blocks stay listed so old releases can still be rebuilt. */
export const BlockStatus = z.enum(['candidate', 'seed', 'evicted']);

const EnvName = z.string().regex(/^[A-Z][A-Z0-9_]*$/);

export const Block = z.strictObject({
	id: z.string().regex(BLOCK_ID),
	slot: z.string(),
	title: z.string().min(1),
	summary: z.string().min(1),
	status: BlockStatus,
	upstream: z.strictObject({
		project: z.string().min(1),
		url: z.url(),
		/** SPDX id, or LicenseRef-* / NOASSERTION until someone reads the upstream licence. */
		license: z.string().min(1),
		/** ISO date a person read the upstream licence, or null if nobody has. A release needs a date. */
		license_checked: z.iso.date().nullable()
	}),
	/** The adapter binding for the Alpha reference stack. */
	alpha: z.strictObject({
		/** Existing keys from web/src/lib/chat/server/flagKeys.ts. All go on when the block is served. */
		flags: z.array(z.string()),
		env: z.strictObject({
			/** Must be set for the block to run, dark or served. */
			required: z.array(EnvName),
			optional: z.array(EnvName),
			/**
			 * Variables that can make Alpha use the block whatever its flags say, because they hold or lead to
			 * an address that may be the block's. Off and dark need them checked by hand.
			 */
			bypass: z.array(EnvName).optional()
		}),
		/** Model ids the block adds, for model blocks. */
		models: z.array(z.string()).optional(),
		/** The selfhost/compose.yaml profile that runs the upstream service. */
		selfhost_profile: z.string().optional()
	}),
	/** Blocks that must be served whenever this one is dark or served. */
	requires: z.array(z.string().regex(BLOCK_ID)),
	/** How often, in days, the block is re-tested against a new upstream version. */
	ttl_days: z.number().int().positive(),
	notes: z.string().optional()
});
export type Block = z.infer<typeof Block>;

/** A deployment's choice for each block, as in the PRD's illustrative config. */
export const Profile = z.strictObject({
	/** The pinned release, `YYYY.MM`. Quote it in YAML: unquoted, 2027.10 reads as the number 2027.1. */
	pantry: z.string().regex(/^\d{4}\.\d{2}$/),
	base: z.string(),
	flags: z.record(z.string().regex(BLOCK_ID), FlagState)
});
export type Profile = z.infer<typeof Profile>;

/** A block someone asked for that is not built yet: a cache miss. */
export const Request = z.strictObject({
	id: z.string().regex(BLOCK_ID),
	asked_by: z.string(),
	want: z.string(),
	next: z.enum(['Discovery', 'Build'])
});
export type Request = z.infer<typeof Request>;
