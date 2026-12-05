/**
 * The Standard Schema v1 interface (https://standardschema.dev), declared here so the package's
 * public declarations name no validation library. Endpoint options are typed with it instead of
 * Zod's classes: better-call infers request types from it, a Zod 4 schema satisfies it
 * structurally, and a consumer on zod@3 (or on no Zod at all) type-checks the declarations.
 */
export interface PublicSchema<Input = unknown, Output = Input> {
	readonly "~standard": PublicSchemaProps<Input, Output>;
}

interface PublicSchemaProps<Input, Output> {
	readonly version: 1;
	readonly vendor: string;
	readonly validate: (
		value: unknown,
	) => PublicSchemaResult<Output> | Promise<PublicSchemaResult<Output>>;
	readonly types?: { readonly input: Input; readonly output: Output } | undefined;
}

type PublicSchemaResult<Output> =
	| { readonly value: Output; readonly issues?: undefined }
	| { readonly issues: ReadonlyArray<PublicSchemaIssue> };

interface PublicSchemaIssue {
	readonly message: string;
	readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}
