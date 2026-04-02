/**
 * TASKS.md Parser for Kanban Board Seeding
 *
 * Parses markdown task lists organized by priority sections into
 * structured task objects ready for D1 INSERT.
 */

export interface ParsedTask {
	id: string;
	title: string;
	body: string;
	column: string;
	position: number;
	created_at: string;
	updated_at: string;
	done_at: string | null;
	tags: string;
	source: string;
}

export interface ParseResult {
	tasks: ParsedTask[];
	skippedLines: number;
	unknownSections: string[];
}

const SECTION_MAP: Record<string, string> = {
	// Priority-based format
	critical: "critical",
	high: "high",
	medium: "medium",
	low: "low",
	someday: "someday",
	// Time-horizon format (R2 TASKS.md)
	now: "critical",
	"this week": "high",
	"waiting / follow-up": "medium",
	"backlog / later": "low",
};

/**
 * Parse a TASKS.md-format markdown string into BoardTask-shaped objects.
 *
 * Format:
 * ```
 * ## Critical
 * - [ ] Open task
 * - [x] Completed task
 * ## High
 * - [ ] Another task
 * ```
 *
 * Checked items (`[x]`) are placed in the "done" column with done_at set.
 * Position is assigned sequentially (1.0, 2.0, ...) within each column.
 */
export function parseTasks(markdown: string): ParseResult {
	const lines = markdown.split("\n");
	const tasks: ParsedTask[] = [];
	let currentSection: string | null = null;
	const now = new Date().toISOString().replace("T", " ").slice(0, 19);
	let skippedLines = 0;
	const unknownSections: string[] = [];

	// Track position per column
	const columnPositions: Record<string, number> = {};

	for (const line of lines) {
		// Match section headers: ## Critical, ## High, etc.
		const sectionMatch = line.match(/^##\s+(.+)$/);
		if (sectionMatch) {
			const sectionName = (sectionMatch[1] ?? "").toLowerCase().trim();
			if (sectionName in SECTION_MAP) {
				currentSection = SECTION_MAP[sectionName] ?? null;
			} else {
				currentSection = null;
				unknownSections.push(sectionMatch[1] ?? "");
			}
			continue;
		}

		if (!currentSection) continue;

		// Match task lines: - [ ] or - [x]
		const taskMatch = line.match(/^-\s+\[([ xX])\]\s+(.+)$/);
		if (!taskMatch) {
			if (line.match(/^[-*]\s+/)) {
				skippedLines++;
			}
			continue;
		}

		const isChecked = (taskMatch[1] ?? "").toLowerCase() === "x";
		const title = (taskMatch[2] ?? "").trim();
		const column = isChecked ? "done" : currentSection;

		// Increment position for target column
		const pos = (columnPositions[column] ?? 0) + 1;
		columnPositions[column] = pos;

		tasks.push({
			id: crypto.randomUUID().replace(/-/g, ""),
			title,
			body: "",
			column,
			position: pos,
			created_at: now,
			updated_at: now,
			done_at: isChecked ? now : null,
			tags: "[]",
			source: "seed:TASKS.md",
		});
	}

	return { tasks, skippedLines, unknownSections };
}
