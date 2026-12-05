const MAX_CAUSE_DEPTH = 5;

function matchesUniqueMarker(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const message = "message" in error && typeof error.message === "string" ? error.message : "";
	if (/unique/i.test(message) || /duplicate/i.test(message)) return true;
	const code = "code" in error && typeof error.code === "string" ? error.code : "";
	return code === "P2002" || code === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE";
}

/**
 * True when a write failed on a unique constraint, which means another writer won the race for the
 * same key. Drivers and ORMs wrap the violation at different depths of `cause`.
 */
export function isUniqueConstraintError(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth++) {
		if (matchesUniqueMarker(current)) return true;
		if (!current || typeof current !== "object" || !("cause" in current)) return false;
		current = current.cause;
	}
	return false;
}
