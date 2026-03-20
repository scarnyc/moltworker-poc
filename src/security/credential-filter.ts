import { CREDENTIAL_PATTERN_FACTORIES } from "./credential-patterns";

const REDACTED = "[REDACTED]";

// ---------------------------------------------------------------------------
// Shannon entropy — detects high-randomness tokens (unknown credential formats)
// ---------------------------------------------------------------------------

export function shannonEntropy(str: string): number {
	if (str.length === 0) return 0;

	const freq = new Map<string, number>();
	for (const char of str) {
		freq.set(char, (freq.get(char) ?? 0) + 1);
	}

	let entropy = 0;
	for (const count of freq.values()) {
		const p = count / str.length;
		entropy -= p * Math.log2(p);
	}
	return entropy;
}

export interface EntropyConfig {
	readonly minLength: number;
	readonly minEntropy: number;
}

const DEFAULT_ENTROPY_CONFIG: EntropyConfig = {
	minLength: 20,
	minEntropy: 4.5,
};

// UUID pattern for allowlisting (entropy ~3.7, would false-positive)
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Hex hashes (SHA-256, MD5, etc.) — these are expected high-entropy strings
const HEX_HASH_PATTERN = /^[0-9a-f]{32,128}$/i;
// Base64 padding — common in legitimate encoded data
const BASE64_DATA_PATTERN = /^[A-Za-z0-9+/]{20,}={1,2}$/;

export function detectHighEntropyStrings(
	text: string,
	config: EntropyConfig = DEFAULT_ENTROPY_CONFIG,
): { detected: boolean; matches: string[] } {
	const matches: string[] = [];

	// Split on whitespace and common delimiters to find individual tokens
	const tokens = text.split(/[\s"',;:{}[\]()]+/).filter(Boolean);

	for (const token of tokens) {
		if (token.length < config.minLength) continue;
		if (UUID_PATTERN.test(token)) continue;
		if (HEX_HASH_PATTERN.test(token)) continue;
		if (BASE64_DATA_PATTERN.test(token)) continue;

		const entropy = shannonEntropy(token);
		if (entropy >= config.minEntropy) {
			matches.push(token);
		}
	}

	return { detected: matches.length > 0, matches };
}

// ---------------------------------------------------------------------------
// Credential filter — pattern matching + entropy detection
// ---------------------------------------------------------------------------

export function filterCredentials(text: string): string {
	try {
		let result = text;
		// Pass 1: Known credential patterns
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

		// Pass 2: Entropy-based detection for unknown credential formats
		// Isolated try-catch so entropy failures preserve Pass 1 results
		try {
			const entropyResult = detectHighEntropyStrings(result);
			if (entropyResult.detected) {
				for (const match of entropyResult.matches) {
					result = result.replaceAll(match, REDACTED);
				}
			}
		} catch (entropyErr) {
			console.error("SECURITY: Entropy detection failed — Pass 1 results preserved:", entropyErr);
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
			} catch (err) {
				console.error(
					`SECURITY: credential pattern "${factory.name}" threw during containsCredential:`,
					err,
				);
				return true; // Fail closed — assume credential present
			}
		});
	} catch (err) {
		console.error("SECURITY: containsCredential failed:", err);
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
