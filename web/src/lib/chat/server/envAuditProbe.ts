// Probe for the env audit: an undeclared read, reverted by the next commit.
import { config } from "$lib/chat/server/config";

export const envAuditProbe = () => Reflect.get(config, "ENV_AUDIT_PROBE_UNDECLARED");
