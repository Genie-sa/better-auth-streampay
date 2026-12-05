/**
 * Zod schemas for absolute URLs. Kept apart from `url.ts` so that the declarations of anything that
 * only names `AbsoluteUrl` (the provider contract, `./payments/server-client`) never import Zod.
 */
import { z } from "zod";
import { type AbsoluteUrl, isAbsoluteUrl } from "./url";

export function createAbsoluteUrlSchema(maxLength?: number): z.ZodType<AbsoluteUrl> {
	return z.custom<AbsoluteUrl>(
		(value) =>
			typeof value === "string" &&
			(maxLength === undefined || value.length <= maxLength) &&
			isAbsoluteUrl(value),
		{
			message:
				maxLength === undefined
					? "Expected an absolute HTTP(S) URL"
					: `Expected an absolute HTTP(S) URL up to ${maxLength} characters`,
		},
	);
}
// Annotated with the one-argument form, which zod@3 and zod@4 both declare, so the public
// declarations do not depend on Zod 4's internal type parameters.
export const absoluteUrlSchema: z.ZodType<AbsoluteUrl> = createAbsoluteUrlSchema();
export const absoluteUrlMax1024Schema: z.ZodType<AbsoluteUrl> = createAbsoluteUrlSchema(1024);
