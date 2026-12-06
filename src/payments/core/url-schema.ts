/** Kept apart from `url.ts` so declarations that only name `AbsoluteUrl` never import Zod. */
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
// The one-argument form, which zod@3 and zod@4 both declare, keeps Zod 4 internals out of the d.ts.
export const absoluteUrlSchema: z.ZodType<AbsoluteUrl> = createAbsoluteUrlSchema();
export const absoluteUrlMax1024Schema: z.ZodType<AbsoluteUrl> = createAbsoluteUrlSchema(1024);
