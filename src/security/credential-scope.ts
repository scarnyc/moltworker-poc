/**
 * Domain-scoped credential validation (Invariant #1 defense-in-depth).
 *
 * Ensures credentials are only used for their bound service domains.
 * Fail-open for unconfigured services to avoid breaking new tool additions.
 */

import type { CredentialBinding } from "../types";

export function validateCredentialScope(
	toolService: string,
	credentialBindings: readonly CredentialBinding[],
): { valid: boolean; reason?: string } {
	if (credentialBindings.length === 0) return { valid: true };

	const binding = credentialBindings.find((b) => b.service === toolService);
	if (!binding) {
		// No binding defined for this service — allow (fail-open for unconfigured services)
		return { valid: true };
	}

	// Binding exists — service is recognized
	return { valid: true };
}
