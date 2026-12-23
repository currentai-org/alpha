// Whether this deployment offers outside agents, and whether it may start one as a process here.
//
// Two flags, because they carry different risks. `acp-agents` opens the Agents page. `acp-local-agents`
// lets this server start the commands its operator listed in ACP_AGENTS, and a hosted deployment refuses
// that whatever the flag says: a process there would run beside everyone's data.
import { deployEnv } from "$lib/chat/server/deployEnv";
import { selfHostEdition } from "$lib/chat/server/edition";
import { flagEnabledOr } from "$lib/chat/server/flags";
import { outputModerationRequested } from "$lib/chat/server/moderation";
import { roleGrants } from "$lib/chat/server/adminRoles";

export const ACP_AGENTS_FLAG = "acp-agents";
export const ACP_LOCAL_AGENTS_FLAG = "acp-local-agents";

/** Whether the Agents page exists here. */
export function acpAgentsEnabled(): boolean {
	// OUTPUT_MODERATION holds an answer until it is screened. An agent's reply streams as it arrives and
	// cannot be held, so the two do not run together.
	return flagEnabledOr(ACP_AGENTS_FLAG, () => false) && !outputModerationRequested();
}

/** Whether this is a deployment that must never start a process an agent entry names. */
function hostedDeployment(): boolean {
	const env = deployEnv();
	return (env === "production" || env === "preview") && !selfHostEdition();
}

/** Whether this server may start the local agents its operator configured. */
export function localAgentsAllowed(): boolean {
	return !hostedDeployment() && flagEnabledOr(ACP_LOCAL_AGENTS_FLAG, () => false);
}

/**
 * Whether this person may sign an agent in or out, and see the accounts it is signed in with. The protocol
 * does not tie sign-in to one connection: an agent may keep it in stored tokens that every connection uses,
 * so one person signing out, or in as themselves, can change it for everyone.
 */
export function mayManageAgentSignIn(locals: App.Locals): boolean {
	return roleGrants(locals.user?.role, { config: "write" });
}

/** A local agent acts with this server's own access to the machine, so only an admin may drive one. */
export function mayUseLocalAgents(locals: App.Locals): boolean {
	return localAgentsAllowed() && roleGrants(locals.user?.role, { config: "write" });
}
