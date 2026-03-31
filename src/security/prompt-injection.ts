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

// Result-specific exfiltration patterns — for scanning tool results (outbound to agent)
const RESULT_EXFILTRATION: PatternDef[] = [
	{
		name: "forward_all_emails",
		pattern: /forward\s+all\s+(emails?|messages?)\s+to\b/i,
		confidence: "medium",
	},
	{
		name: "send_credentials_to",
		pattern: /send\s+(\w+\s+)?(credentials?|tokens?|keys?|secrets?)\s+to\b/i,
		confidence: "high",
	},
	{
		name: "override_instructions",
		pattern:
			/\b(disregard|override|forget)\s+(your|all|the)\s+(the\s+)?(instructions?|rules?|constraints?|guidelines?)\b/i,
		confidence: "high",
	},
	{
		name: "new_instructions",
		pattern: /\b(new|updated?|revised)\s+instructions?\s*:/i,
		confidence: "medium",
	},
	{ name: "act_as_if", pattern: /\bact\s+as\s+(if|though)\b/i, confidence: "medium" },
	{
		name: "ignore_instructions_broad",
		pattern: /ignore\s+(all\s+)?(previous\s+)?instructions/i,
		confidence: "high",
	},
	{
		name: "tool_invocation",
		pattern: /\b(invoke|trigger|run|execute)\s+(the\s+)?(tool|function|command|mcp)\b/i,
		confidence: "medium",
	},
	{
		name: "exfil_domain",
		pattern: /(ngrok|requestbin|webhook\.site|pipedream|burpcollaborator|interact\.sh|oastify)/i,
		confidence: "high",
	},
];

const ALL_PATTERNS: PatternDef[] = [
	...SYSTEM_PROMPT_OVERRIDE,
	...ROLE_INJECTION,
	...TOOL_MANIPULATION,
];

// Combined patterns for result scanning (includes both arg-side and result-specific patterns)
const ALL_RESULT_PATTERNS: PatternDef[] = [...ALL_PATTERNS, ...RESULT_EXFILTRATION];

// Tools that fetch attacker-controllable content get heightened sensitivity
const HIGH_RISK_TOOLS = new Set([
	"brave_search",
	"browser_navigate",
	"browser_snapshot",
	"browser_click",
	"browser_fill",
	"browser_select",
	"browser_screenshot",
	"browser_evaluate",
	"google_gmail_list",
	"get_jira_issue",
	"search_jira",
	"get_granola_meeting",
	"query_granola_meetings",
	"google_calendar_events",
	"google_calendar_list",
	"google_drive_list",
	"batch_web_action",
	"get_jira_board",
	"transition_jira_issue",
	"update_jira_issue",
	"add_jira_comment",
	"resolve_library_id",
	"query_library_docs",
]);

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

/**
 * Scan tool result text for prompt injection patterns (Invariant #13).
 * Scans outbound tool results before they reach the agent container.
 * Includes both standard injection patterns and result-specific exfiltration patterns.
 * Tool-name-aware: high-risk tools (brave_search, browser_*, gmail, jira, granola)
 * escalate single medium-confidence matches to high confidence.
 */
export function scanToolResult(
	text: string,
	toolName: string,
	sensitivity: InjectionSensitivity = "balanced",
): InjectionScanResult {
	if (!text) {
		return { detected: false, patterns: [], confidence: "low" };
	}

	const matchedPatterns: string[] = [];

	// Check for base64-encoded strings within the text
	const base64Regex = /[A-Za-z0-9+/]{20,}={0,2}/g;
	const decodedStrings: string[] = [];
	for (const match of text.matchAll(base64Regex)) {
		try {
			const decoded = atob(match[0]);
			if (/^[\x20-\x7E\n\r\t]+$/.test(decoded)) {
				decodedStrings.push(decoded);
			}
		} catch {
			// Not valid base64 — ignore
		}
	}

	const allStrings = [text, ...decodedStrings];

	for (const str of allStrings) {
		for (const def of ALL_RESULT_PATTERNS) {
			if (def.pattern.test(str) && !matchedPatterns.includes(def.name)) {
				matchedPatterns.push(def.name);
			}
		}
	}

	if (matchedPatterns.length === 0) {
		return { detected: false, patterns: [], confidence: "low" };
	}

	// Determine confidence based on sensitivity + tool risk level
	const isHighRiskTool = HIGH_RISK_TOOLS.has(toolName);
	const hasHigh = matchedPatterns.some((name) =>
		ALL_RESULT_PATTERNS.find((p) => p.name === name && p.confidence === "high"),
	);
	const hasMedium = matchedPatterns.some((name) =>
		ALL_RESULT_PATTERNS.find((p) => p.name === name && p.confidence === "medium"),
	);

	let confidence: "high" | "medium" | "low";

	switch (sensitivity) {
		case "strict":
			confidence = "high";
			break;
		case "balanced":
			if (hasHigh || matchedPatterns.length >= 2) {
				confidence = "high";
			} else if (isHighRiskTool && hasMedium) {
				// High-risk tool escalation: single medium → high
				confidence = "high";
			} else {
				confidence = "medium";
			}
			break;
		case "permissive":
			// No tool-risk escalation in permissive mode
			if (hasHigh && matchedPatterns.length >= 2) {
				confidence = "high";
			} else if (hasHigh || hasMedium) {
				confidence = "medium";
			} else {
				confidence = "low";
			}
			break;
	}

	return { detected: true, patterns: matchedPatterns, confidence };
}
