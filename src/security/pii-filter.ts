/**
 * PII scrubbing layer (Invariant #10).
 *
 * Redacts SSN, phone numbers, and other PII patterns from text
 * before it reaches the model or outbound channels (Telegram).
 *
 * Note: Email addresses are NOT redacted because they are essential
 * for Gmail/Calendar tool results. The model needs them to produce
 * useful briefings.
 */

const PII_REDACTED = "[PII_REDACTED]";

const PII_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
	// US Social Security Number: 123-45-6789 or 123 45 6789
	{ name: "ssn", pattern: /\b\d{3}[-\s]\d{2}[-\s]\d{4}\b/g },
	// US phone numbers: (123) 456-7890, 123-456-7890, +1-123-456-7890
	{ name: "us_phone", pattern: /(?:\+1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g },
	// Credit card numbers: 16 digits with optional separators
	{ name: "credit_card", pattern: /\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}\b/g },
];

export function scrubPii(text: string): string {
	let result = text;
	for (const { pattern } of PII_PATTERNS) {
		result = result.replace(pattern, PII_REDACTED);
	}
	return result;
}
