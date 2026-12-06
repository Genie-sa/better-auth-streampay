/** Standard Schema v1 interface, declared here so public declarations name no validation library. */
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
