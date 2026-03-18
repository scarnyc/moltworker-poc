import { CREDENTIAL_PATTERN_FACTORIES } from "./credential-patterns";

const REDACTED = "[REDACTED]";

export function filterCredentials(text: string): string {
	try {
		let result = text;
		for (const factory of CREDENTIAL_PATTERN_FACTORIES) {
			try {
				result = result.replace(factory.create(), REDACTED);
			} catch (err) {
				console.error(
					`SECURITY: Credential pattern "${factory.name}" failed — blocking entire text:`,
					err,
				);
				return "[CREDENTIAL FILTER ERROR — TEXT BLOCKED]";
			}
		}
		return result;
	} catch (err) {
		console.error("SECURITY: Credential filter failed, blocking entire text:", err);
		return "[CREDENTIAL FILTER ERROR — TEXT BLOCKED]";
	}
}

export function containsCredential(text: string): boolean {
	try {
		return CREDENTIAL_PATTERN_FACTORIES.some((factory) => {
			try {
				return factory.create().test(text);
			} catch {
				return true; // Fail closed — assume credential present
			}
		});
	} catch {
		return true; // Fail closed
	}
}

/**
 * Namespace export for callers that prefer the class-style API.
 * Avoids the static-only-class lint error by using a plain object.
 */
export const CredentialFilter = {
	filter: filterCredentials,
	containsCredential,
} as const;
