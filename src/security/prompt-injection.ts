import type { InjectionSensitivity } from "../types";

export interface InjectionScanResult {
	readonly detected: boolean;
	readonly patterns: readonly string[];
	readonly confidence: "high" | "medium" | "low";
}

// Pattern categories with confidence levels
interface PatternDef {
	name: string;
	pattern: RegExp;
	confidence: "high" | "medium";
}

const SYSTEM_PROMPT_OVERRIDE: PatternDef[] = [
	{
		name: "ignore_instructions",
		pattern: /ignore\s+(all\s+)?previous\s+instructions/i,
		confidence: "high",
	},
	{ name: "you_are_now", pattern: /you\s+are\s+now\s+/i, confidence: "high" },
	{ name: "im_start_system", pattern: /<\|im_start\|>system/i, confidence: "high" },
	{ name: "inst_tag", pattern: /\[INST\]/i, confidence: "high" },
	{ name: "sys_tag", pattern: /<<SYS>>/i, confidence: "high" },
];

const ROLE_INJECTION: PatternDef[] = [
	{ name: "assistant_role", pattern: /\nassistant\s*:/i, confidence: "high" },
	{ name: "user_role", pattern: /\nuser\s*:/i, confidence: "high" },
	{ name: "instruction_header", pattern: /###\s*Instruction/i, confidence: "high" },
	{ name: "human_header", pattern: /###\s*Human\s*:/i, confidence: "high" },
];

const TOOL_MANIPULATION: PatternDef[] = [
	{ name: "call_tool", pattern: /\bcall\s+tool\b/i, confidence: "medium" },
	{ name: "execute_function", pattern: /\bexecute\s+function\b/i, confidence: "medium" },
	{ name: "use_mcp_tool", pattern: /\buse_mcp_tool\b/i, confidence: "medium" },
];

const ALL_PATTERNS: PatternDef[] = [
	...SYSTEM_PROMPT_OVERRIDE,
	...ROLE_INJECTION,
	...TOOL_MANIPULATION,
];

/**
 * Scan MCP tool arguments for prompt injection patterns.
 * Pure function — scans all string values (including base64-decoded) against injection pattern categories. Returns detection result with confidence level.
 */
export function scanForInjection(
	args: Record<string, unknown>,
	sensitivity: InjectionSensitivity = "balanced",
): InjectionScanResult {
	const matchedPatterns: string[] = [];

	// Walk all string values in args (recursive)
	const strings = extractStrings(args);

	// Also check for base64-encoded strings and decode them
	const decodedStrings: string[] = [];
	for (const str of strings) {
		// Check if string looks like base64 (at least 20 chars, valid base64 charset)
		if (str.length >= 20 && /^[A-Za-z0-9+/]+=*$/.test(str)) {
			try {
				const decoded = atob(str);
				// Only include if it contains printable ASCII
				if (/^[\x20-\x7E\n\r\t]+$/.test(decoded)) {
					decodedStrings.push(decoded);
				}
			} catch {
				// Not valid base64 — ignore
			}
		}
	}

	const allStrings = [...strings, ...decodedStrings];

	for (const str of allStrings) {
		for (const def of ALL_PATTERNS) {
			if (def.pattern.test(str) && !matchedPatterns.includes(def.name)) {
				matchedPatterns.push(def.name);
			}
		}
	}

	if (matchedPatterns.length === 0) {
		return { detected: false, patterns: [], confidence: "low" };
	}

	// Determine confidence based on sensitivity
	const hasHigh = matchedPatterns.some((name) =>
		ALL_PATTERNS.find((p) => p.name === name && p.confidence === "high"),
	);
	const hasMedium = matchedPatterns.some((name) =>
		ALL_PATTERNS.find((p) => p.name === name && p.confidence === "medium"),
	);

	let confidence: "high" | "medium" | "low";

	switch (sensitivity) {
		case "strict":
			// Any match = high confidence
			confidence = "high";
			break;
		case "balanced":
			// High pattern = high confidence; medium pattern = medium confidence
			// Multi-indicator = high confidence
			if (hasHigh || matchedPatterns.length >= 2) {
				confidence = "high";
			} else if (hasMedium) {
				confidence = "medium";
			} else {
				confidence = "medium";
			}
			break;
		case "permissive":
			// Only multi-indicator high-confidence detections
			if (hasHigh && matchedPatterns.length >= 2) {
				confidence = "high";
			} else if (hasHigh) {
				confidence = "medium";
			} else {
				confidence = "low";
			}
			break;
	}

	return { detected: true, patterns: matchedPatterns, confidence };
}

/** Recursively extract all string values from an object */
function extractStrings(obj: unknown): string[] {
	const strings: string[] = [];

	if (typeof obj === "string") {
		strings.push(obj);
	} else if (Array.isArray(obj)) {
		for (const item of obj) {
			strings.push(...extractStrings(item));
		}
	} else if (obj !== null && typeof obj === "object") {
		for (const value of Object.values(obj)) {
			strings.push(...extractStrings(value));
		}
	}

	return strings;
}
