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
	// Backreferences ensure consistent separator (all dashes OR all spaces) to avoid false positives on dates
	{ name: "ssn", pattern: /\b\d{3}(-)\d{2}\1\d{4}\b|\b\d{3}( )\d{2}\2\d{4}\b/g },
	// US phone numbers — requires either:
	//   - parenthesized area code: (123) 456-7890
	//   - country code prefix: +1-123-456-7890, +1 123.456.7890
	// Bare digit sequences like 123-456-7890 are NOT matched to avoid
	// false positives on Zoom meeting IDs, calendar event IDs, etc.
	{
		name: "us_phone",
		pattern: /(?:\+1[-.\s]?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}|\(\d{3}\)[-.\s]?\d{3}[-.\s]\d{4})\b/g,
	},
	// Credit card numbers: 4 groups of 4 digits with separators (requires separators
	// to avoid matching 16-digit numeric IDs)
	{ name: "credit_card", pattern: /\b\d{4}[-\s]\d{4}[-\s]\d{4}[-\s]\d{4}\b/g },
	// International phone with country code: +44 20 1234 5678, +49-30-12345678, +33.1.23.45.67.89
	{
		name: "intl_phone",
		pattern: /\+\d{1,3}[-.\s]?\(?\d{1,4}\)?[-.\s]?\d{2,4}[-.\s]?\d{2,4}(?:[-.\s]?\d{2,4}){0,3}\b/g,
	},
	// IBAN: GB29 NWBK 6016 1331 9268 19
	{
		name: "iban",
		pattern: /\b[A-Z]{2}\d{2}[\s]?[A-Z0-9]{4}[\s]?(?:[A-Z0-9]{4}[\s]?){2,7}[A-Z0-9]{0,4}\b/g,
	},
	// Date of birth in context: "DOB: 01/15/1990" or "date of birth: 1990-01-15"
	{
		name: "dob",
		pattern: /\b(?:DOB|date of birth|born)\s*[:\-]?\s*\d{1,4}[\/\-]\d{1,2}[\/\-]\d{2,4}\b/gi,
	},
];

export function scrubPii(text: string): string {
	let result = text;
	for (const { name, pattern } of PII_PATTERNS) {
		try {
			result = result.replace(pattern, PII_REDACTED);
		} catch (err) {
			console.error(`SECURITY: PII pattern "${name}" failed:`, err);
			// Continue with remaining patterns rather than crashing
		}
	}
	return result;
}
