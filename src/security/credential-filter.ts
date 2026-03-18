import { CREDENTIAL_PATTERN_FACTORIES } from "./credential-patterns";

const REDACTED = "[REDACTED]";

export function filterCredentials(text: string): string {
	let result = text;
	for (const factory of CREDENTIAL_PATTERN_FACTORIES) {
		result = result.replace(factory.create(), REDACTED);
	}
	return result;
}

export function containsCredential(text: string): boolean {
	return CREDENTIAL_PATTERN_FACTORIES.some((factory) => factory.create().test(text));
}

/**
 * Namespace export for callers that prefer the class-style API.
 * Avoids the static-only-class lint error by using a plain object.
 */
export const CredentialFilter = {
	filter: filterCredentials,
	containsCredential,
} as const;
