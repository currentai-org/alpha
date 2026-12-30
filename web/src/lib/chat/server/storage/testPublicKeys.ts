// PublicKeyRecords over a map, for specs that run without a database.
import type { PublicKeyRecords } from "./publicKeyRecords";

export function mapPublicKeys(): PublicKeyRecords & { rows: Map<string, string> } {
	const rows = new Map<string, string>();
	const key = (grant: { root: string; id: string }, purpose: string) => `${grant.root}:${grant.id}:${purpose}`;
	return {
		rows,
		read: async (grant, purpose) => rows.get(key(grant, purpose)) ?? null,
		write: async (grant, purpose, publicKey) => void rows.set(key(grant, purpose), publicKey),
		forget: async (grant, purpose) => void rows.delete(key(grant, purpose)),
	};
}
