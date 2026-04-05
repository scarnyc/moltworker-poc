/**
 * Pre-session Context Enrichment
 *
 * Queries D1 for situational context (board tasks, scheduled tasks, memory principles)
 * and formats a compact summary for injection into OpenClaw prompts.
 *
 * All queries use Promise.allSettled for graceful degradation — if any query fails,
 * that section is silently omitted. If ALL fail, returns empty string.
 */

/** Maximum characters for the enrichment block (truncated with "..." if exceeded). */
export const CONTEXT_ENRICHMENT_MAX_CHARS = 1500;

interface BoardTaskRow {
	id: string;
	title: string;
	column: string;
}

interface ScheduledTaskRow {
	id: string;
	summary: string;
	trigger_at: string;
	status: string;
}

interface MemoryPrincipleRow {
	title: string;
	content: string;
}

/**
 * Build a situational context block from D1 data.
 * Returns a `## Situational context` markdown section, or "" if nothing available.
 */
export async function buildContextEnrichment(db: D1Database): Promise<string> {
	const [boardResult, scheduledResult, principlesResult] = await Promise.allSettled([
		queryBoardTasks(db),
		queryScheduledTasks(db),
		queryMemoryPrinciples(db),
	]);

	const sections: string[] = [];

	if (boardResult.status === "fulfilled" && boardResult.value.length > 0) {
		const titles = boardResult.value.map((t) => t.title);
		sections.push(`Board (critical/high): ${titles.join(", ")}`);
	}

	if (scheduledResult.status === "fulfilled" && scheduledResult.value.length > 0) {
		const items = scheduledResult.value.map((t) => {
			const date = t.trigger_at.slice(0, 10);
			return `${t.summary} (due ${date})`;
		});
		sections.push(`Upcoming scheduled: ${items.join(", ")}`);
	}

	if (principlesResult.status === "fulfilled" && principlesResult.value.length > 0) {
		const titles = principlesResult.value.map((p) => p.title);
		sections.push(`Active principles: ${titles.join(", ")}`);
	}

	if (sections.length === 0) return "";

	let output = `## Situational context\n${sections.join("\n")}`;

	if (output.length > CONTEXT_ENRICHMENT_MAX_CHARS) {
		output = `${output.slice(0, CONTEXT_ENRICHMENT_MAX_CHARS - 3)}...`;
	}

	return output;
}

// ---------------------------------------------------------------------------
// Internal query helpers — each wrapped in try/catch for isolation
// ---------------------------------------------------------------------------

async function queryBoardTasks(db: D1Database): Promise<BoardTaskRow[]> {
	const result = await db
		.prepare(
			`SELECT id, title, "column" FROM board_tasks WHERE "column" IN ('critical', 'high') AND done_at IS NULL ORDER BY "column", position LIMIT 10`,
		)
		.bind()
		.all<BoardTaskRow>();
	return result.results;
}

async function queryScheduledTasks(db: D1Database): Promise<ScheduledTaskRow[]> {
	const result = await db
		.prepare(
			`SELECT id, summary, trigger_at, status FROM scheduled_tasks WHERE status IN ('pending', 'approved') ORDER BY trigger_at ASC LIMIT 5`,
		)
		.bind()
		.all<ScheduledTaskRow>();
	return result.results;
}

async function queryMemoryPrinciples(db: D1Database): Promise<MemoryPrincipleRow[]> {
	const result = await db
		.prepare(
			`SELECT title, content FROM memory_entries WHERE category = 'principle' AND archived_at IS NULL ORDER BY indexed_at DESC LIMIT 5`,
		)
		.bind()
		.all<MemoryPrincipleRow>();
	return result.results;
}
