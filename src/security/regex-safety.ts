/**
 * Check if a regex pattern is potentially unsafe (ReDoS risk).
 *
 * Checks for:
 * 1. Pattern length > 200 chars (excessive complexity)
 * 2. Nested quantifiers like (a+)+ or (a*)* (exponential backtracking)
 *
 * @returns null if safe, or a string describing the issue if unsafe
 */
export function checkRegexSafety(pattern: string): string | null {
	if (pattern.length > 200) {
		return "regex pattern exceeds 200 character safety limit";
	}
	// Detect nested quantifiers: quantifier followed by another quantifier
	const NESTED_QUANTIFIER = /(\+|\*|\{[^}]+\})\)?(\+|\*|\{[^}]+\})/;
	if (NESTED_QUANTIFIER.test(pattern)) {
		return "regex contains nested quantifiers (potential ReDoS)";
	}
	return null;
}
