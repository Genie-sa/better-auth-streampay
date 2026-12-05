import type { PaymentIncompleteKind, PaymentOrderState } from "./types";

/** How strong each kind is: an observation with several reasons takes the strongest. */
const STRENGTH: Readonly<Record<PaymentIncompleteKind, number>> = { scope: 0, limit: 1, gap: 2 };

/** One reason an observation may be missing money, with its kind (`PaymentOrderState.incompleteKind`). */
export interface IncompleteNote {
	reason: string;
	kind: PaymentIncompleteKind;
}

/** The strongest of several kinds (`"gap"` over `"limit"` over `"scope"`), or undefined for none. */
export function strongestIncompleteKind(
	...kinds: ReadonlyArray<PaymentIncompleteKind | undefined>
): PaymentIncompleteKind | undefined {
	let strongest: PaymentIncompleteKind | undefined;
	for (const kind of kinds)
		if (kind !== undefined && (strongest === undefined || STRENGTH[kind] > STRENGTH[strongest]))
			strongest = kind;
	return strongest;
}

/**
 * The `incomplete` and `incompleteKind` fields of an observation with these reasons: the reasons
 * joined (each once, in order) and the strongest kind. Empty when there are none.
 */
export function incompleteFields(
	notes: readonly IncompleteNote[],
): Pick<PaymentOrderState, "incomplete" | "incompleteKind" | "incompleteKinds"> {
	const reasons = [...new Set(notes.map((note) => note.reason).filter((reason) => reason !== ""))];
	const kind = strongestIncompleteKind(...notes.map((note) => note.kind));
	if (reasons.length === 0 || kind === undefined) return {};
	// Every contributing kind, when there is more than one (round 18, engine important 4): the
	// strongest is the display label, and the engine decides on all of them.
	const kinds = (["gap", "limit", "scope"] as const).filter((candidate) =>
		notes.some((note) => note.kind === candidate && note.reason !== ""),
	);
	return {
		incomplete: reasons.join("; "),
		incompleteKind: kind,
		...(kinds.length > 1 ? { incompleteKinds: kinds } : {}),
	};
}

/**
 * Every kind an observation's incompleteness contributes (round 18, engine important 4): its
 * `incompleteKinds` when it lists them, with its `incompleteKind` (`incompleteKindOf`), so a
 * `"scope"` beside a stronger `"limit"` is never lost to the display label. Empty when it is
 * complete. Values other than the three kinds are ignored.
 */
export function incompleteKindsOf(
	remote: Pick<PaymentOrderState, "incomplete" | "incompleteKind" | "incompleteKinds">,
): ReadonlySet<PaymentIncompleteKind> {
	const strongest = incompleteKindOf(remote);
	if (strongest === undefined) return new Set();
	const kinds = new Set<PaymentIncompleteKind>([strongest]);
	if (Array.isArray(remote.incompleteKinds))
		for (const kind of remote.incompleteKinds)
			if (kind === "scope" || kind === "limit" || kind === "gap") kinds.add(kind);
	return kinds;
}

/**
 * The kind an observation's incompleteness counts as (round 15): its `incompleteKind`, `"gap"` when
 * it is incomplete without one (an adapter that names no kind cannot vouch that no money is
 * missing), undefined when it is complete.
 */
export function incompleteKindOf(
	remote: Pick<PaymentOrderState, "incomplete" | "incompleteKind">,
): PaymentIncompleteKind | undefined {
	if (remote.incomplete === undefined) return undefined;
	return remote.incompleteKind === "scope" ||
		remote.incompleteKind === "limit" ||
		remote.incompleteKind === "gap"
		? remote.incompleteKind
		: "gap";
}
