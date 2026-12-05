import type { PaymentIncompleteKind, PaymentOrderState } from "./types";

const STRENGTH: Readonly<Record<PaymentIncompleteKind, number>> = { scope: 0, limit: 1, gap: 2 };

export interface IncompleteNote {
	reason: string;
	kind: PaymentIncompleteKind;
}

export function strongestIncompleteKind(
	...kinds: ReadonlyArray<PaymentIncompleteKind | undefined>
): PaymentIncompleteKind | undefined {
	let strongest: PaymentIncompleteKind | undefined;
	for (const kind of kinds)
		if (kind !== undefined && (strongest === undefined || STRENGTH[kind] > STRENGTH[strongest]))
			strongest = kind;
	return strongest;
}

export function incompleteFields(
	notes: readonly IncompleteNote[],
): Pick<PaymentOrderState, "incomplete" | "incompleteKind" | "incompleteKinds"> {
	const reasons = [...new Set(notes.map((note) => note.reason).filter((reason) => reason !== ""))];
	const kind = strongestIncompleteKind(...notes.map((note) => note.kind));
	if (reasons.length === 0 || kind === undefined) return {};
	const kinds = (["gap", "limit", "scope"] as const).filter((candidate) =>
		notes.some((note) => note.kind === candidate && note.reason !== ""),
	);
	return {
		incomplete: reasons.join("; "),
		incompleteKind: kind,
		...(kinds.length > 1 ? { incompleteKinds: kinds } : {}),
	};
}

/** Every contributing kind, so a `"scope"` beside a stronger `"limit"` is not lost. */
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

/** No kind counts as `"gap"`: the adapter cannot vouch that no money is missing. */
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
