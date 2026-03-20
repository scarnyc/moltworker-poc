/**
 * Domain-scoped credential validation (Invariant #1 defense-in-depth).
 *
 * Ensures credentials are only used for their bound service domains.
 * Fail-open for unconfigured services to avoid breaking new tool additions.
 */

import type { CredentialBinding } from "../types";

export function validateCredentialScope(
	toolService: string,
	targetDomain: string,
	credentialBindings: readonly CredentialBinding[],
): { valid: boolean; reason?: string } {
	if (credentialBindings.length === 0) return { valid: true };

	const binding = credentialBindings.find((b) => b.service === toolService);
	if (!binding) {
		// No binding defined for this service — allow (fail-open for unconfigured services)
		return { valid: true };
	}

	// Validate target domain against the binding's allowed domains
	const hostname = targetDomain.toLowerCase();
	const allowed = binding.boundDomains.some(
		(d) => hostname === d || hostname.endsWith(`.${d}`),
	);

	if (!allowed) {
		return {
			valid: false,
			reason: `Credential for "${toolService}" not valid for domain "${targetDomain}" (allowed: ${binding.boundDomains.join(", ")})`,
		};
	}

	return { valid: true };
}
