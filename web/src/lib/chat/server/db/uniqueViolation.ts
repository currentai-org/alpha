/** Postgres unique_violation (23505), however drizzle wraps the driver error. */
export function isUniqueViolation(err: unknown): boolean {
	const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
	return e?.code === "23505" || e?.cause?.code === "23505";
}
