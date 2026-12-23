/**
 * Why the model gateway is not answering this person, when it takes their own sign-in
 * (MODEL_GATEWAY_USES_SIGN_IN). Also the `reason` on a refused request and on a failed turn.
 */
export const GATEWAY_PROBLEMS = [
	/** Their organisation sign-in ended, or they never signed in that way. */
	"sign_in_required",
	/** The sign-in could not be renewed because the provider did not answer. */
	"sign_in_unavailable",
	/** The gateway does not accept their account: not set up yet, or switched off. */
	"gateway_refused",
	/** The gateway did not answer. */
	"gateway_unavailable",
	/** The gateway answered, and lists no model for them. */
	"no_models",
	/** The model they sent to is no longer theirs to use. On a failed turn only. */
	"model_withdrawn",
] as const;
export type GatewayProblem = (typeof GATEWAY_PROBLEMS)[number];

export const isGatewayProblem = (value: unknown): value is GatewayProblem =>
	(GATEWAY_PROBLEMS as readonly unknown[]).includes(value);
