/**
 * SessionDO — Durable Object for session state management.
 *
 * Uses colocated SQLite (this.ctx.storage.sql) for all state.
 * NEVER caches state in JS variables — DO can be evicted between messages.
 *
 * One instance per Telegram chatId (addressed via idFromName(chatId)).
 * Receives JSON POST requests dispatched to RPC methods.
 */

import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { classifyGeminiError } from "../routing/gemini-errors";
import { GEMINI_SUMMARIZATION_MODEL } from "../routing/gemini-models";
import { filterCredentials } from "../security/credential-filter";
import { scrubPii } from "../security/pii-filter";
import type { Env } from "../types";
import { formatContextForInjection } from "./context-injection";
import { CONTEXT_MAX_CHARS, MAX_CONTEXT_TURNS, SESSION_IDLE_MS, SUMMARY_ALARM_MS } from "./types";
import type { SessionTurn } from "./types";

// ---------------------------------------------------------------------------
// RPC interface
// ---------------------------------------------------------------------------

interface RpcRequest {
	method:
		| "addTurn"
		| "getActiveSession"
		| "clearActiveSession"
		| "lookupTurnSession"
		| "getContextForInjection"
		| "checkBudget"
		| "consumeBudget"
		| "_triggerAlarm";
	params: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// SessionDO
// ---------------------------------------------------------------------------

export class SessionDO extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.#initSchema();
	}

	// -----------------------------------------------------------------------
	// Schema initialization
	// -----------------------------------------------------------------------

	#initSchema(): void {
		const sql = this.ctx.storage.sql;
		sql.exec(
			`CREATE TABLE IF NOT EXISTS turns (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT NOT NULL,
				turn_number INTEGER NOT NULL,
				role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
				content TEXT NOT NULL,
				message_id INTEGER,
				token_estimate INTEGER,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				UNIQUE(session_id, turn_number, role)
			)`,
		);
		sql.exec(
			`CREATE TABLE IF NOT EXISTS sessions (
				session_id TEXT PRIMARY KEY,
				created_at TEXT NOT NULL,
				last_activity_at TEXT NOT NULL,
				summary_status TEXT DEFAULT 'none' CHECK(summary_status IN ('none', 'draft', 'archived')),
				turn_count INTEGER DEFAULT 0
			)`,
		);
		sql.exec(
			`CREATE TABLE IF NOT EXISTS tool_budgets (
				session_id TEXT NOT NULL,
				tool_name TEXT NOT NULL,
				used INTEGER NOT NULL DEFAULT 0,
				budget_limit INTEGER NOT NULL,
				PRIMARY KEY (session_id, tool_name)
			)`,
		);
	}

	// -----------------------------------------------------------------------
	// fetch() — RPC dispatcher
	// -----------------------------------------------------------------------

	async fetch(request: Request): Promise<Response> {
		try {
			const body = (await request.json()) as RpcRequest;

			switch (body.method) {
				case "addTurn":
					return json(await this.#addTurn(body.params));
				case "getActiveSession":
					return json(await this.#getActiveSession());
				case "clearActiveSession":
					return json(await this.#clearActiveSession());
				case "lookupTurnSession":
					return json(await this.#lookupTurnSession(body.params));
				case "getContextForInjection":
					return json(await this.#getContextForInjection(body.params));
				case "checkBudget":
					return json(this.#checkBudget(body.params));
				case "consumeBudget":
					return json(this.#consumeBudget(body.params));
				case "_triggerAlarm":
					return json(await this.#triggerAlarm(body.params));
				default:
					return json(
						{
							error: `Unknown method: ${String((body as { method: string }).method)}`,
						},
						400,
					);
			}
		} catch (err) {
			const msg = filterCredentials(err instanceof Error ? err.message : String(err));
			console.error(`[SessionDO] RPC error: ${msg}`);
			return json({ error: msg }, 500);
		}
	}

	// -----------------------------------------------------------------------
	// alarm() — deferred summarization after silence
	// -----------------------------------------------------------------------

	async alarm(): Promise<void> {
		try {
			await processAlarmSummary(this.ctx.storage.sql, this.env);
		} catch (err) {
			const msg = filterCredentials(err instanceof Error ? err.message : String(err));
			console.error(
				`[SessionDO] CRITICAL: Alarm handler failed — session turns may not be archived: ${msg}`,
			);
			// Re-schedule alarm so we can retry (5 min backoff)
			try {
				await this.ctx.storage.setAlarm(Date.now() + 5 * 60 * 1000);
			} catch (alarmErr) {
				console.error(
					`[SessionDO] Failed to reschedule alarm: ${alarmErr instanceof Error ? alarmErr.message : String(alarmErr)}`,
				);
			}
		}
	}

	// -----------------------------------------------------------------------
	// RPC methods (private)
	// -----------------------------------------------------------------------

	static readonly AddTurnSchema = z.object({
		sessionId: z.string().regex(/^[a-zA-Z0-9_-]+$/, "Invalid session ID format"),
		role: z.enum(["user", "assistant"]),
		content: z.string().min(1),
		messageId: z.number().optional(),
	});

	async #addTurn(params: Record<string, unknown>): Promise<{ ok: true; turnNumber: number }> {
		const parsed = SessionDO.AddTurnSchema.parse(params);
		const sessionId = parsed.sessionId;
		const role = parsed.role;
		const content = parsed.content;
		const messageId = parsed.messageId ?? null;
		const tokenEstimate = Math.ceil(content.length / 4);

		const sql = this.ctx.storage.sql;

		// Next turn number for this session
		const row = sql
			.exec<{ next_turn: number }>(
				"SELECT COALESCE(MAX(turn_number), 0) + 1 AS next_turn FROM turns WHERE session_id = ?",
				sessionId,
			)
			.one();
		const turnNumber = row.next_turn;

		// Insert the turn
		sql.exec(
			`INSERT INTO turns (session_id, turn_number, role, content, message_id, token_estimate)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			sessionId,
			turnNumber,
			role,
			content,
			messageId,
			tokenEstimate,
		);

		// Upsert session metadata
		sql.exec(
			`INSERT INTO sessions (session_id, created_at, last_activity_at, turn_count)
			 VALUES (?, datetime('now'), datetime('now'), 1)
			 ON CONFLICT(session_id) DO UPDATE SET
				last_activity_at = datetime('now'),
				turn_count = turn_count + 1`,
			sessionId,
		);

		// Reset summary alarm (fires after SUMMARY_ALARM_MS of silence)
		await this.ctx.storage.setAlarm(Date.now() + SUMMARY_ALARM_MS);

		return { ok: true, turnNumber };
	}

	async #getActiveSession(): Promise<{ sessionId: string | null }> {
		const rows = this.ctx.storage.sql
			.exec<{ session_id: string }>(
				`SELECT session_id FROM sessions
				 WHERE last_activity_at > datetime('now', '-${SESSION_IDLE_MS / 60000} minutes')
				   AND session_id NOT LIKE 'briefing-%'
				   AND session_id NOT LIKE 'scheduled-%'
				 ORDER BY last_activity_at DESC, rowid DESC LIMIT 1`,
			)
			.toArray();

		if (rows.length === 0) {
			return { sessionId: null };
		}

		const sessionId = rows[0]?.session_id;
		if (!sessionId) {
			return { sessionId: null };
		}

		// Sliding window — touch last_activity_at
		this.ctx.storage.sql.exec(
			"UPDATE sessions SET last_activity_at = datetime('now') WHERE session_id = ?",
			sessionId,
		);

		return { sessionId };
	}

	/**
	 * Expire the active session so the next message creates a fresh container.
	 * Used by the /new Telegram command to force a config/image refresh.
	 */
	async #clearActiveSession(): Promise<{ cleared: boolean }> {
		const result = this.ctx.storage.sql.exec(
			`UPDATE sessions SET last_activity_at = datetime('now', '-999 minutes')
			 WHERE last_activity_at > datetime('now', '-${SESSION_IDLE_MS / 60000} minutes')
			   AND session_id NOT LIKE 'briefing-%'
			   AND session_id NOT LIKE 'scheduled-%'`,
		);
		return { cleared: result.rowsWritten > 0 };
	}

	async #lookupTurnSession(params: Record<string, unknown>): Promise<{ sessionId: string | null }> {
		const messageId = Number(params.messageId);
		const rows = this.ctx.storage.sql
			.exec<{ session_id: string }>(
				"SELECT session_id FROM turns WHERE message_id = ? LIMIT 1",
				messageId,
			)
			.toArray();

		return {
			sessionId: rows.length > 0 ? (rows[0]?.session_id ?? null) : null,
		};
	}

	#checkBudget(params: Record<string, unknown>): {
		allowed: boolean;
		remaining: number;
		limit: number;
	} {
		const sessionId = String(params.sessionId);
		const toolName = String(params.toolName);
		const budgetLimit = typeof params.budgetLimit === "number" ? params.budgetLimit : 0;

		if (budgetLimit <= 0) return { allowed: true, remaining: -1, limit: -1 }; // unlimited

		const row = this.ctx.storage.sql
			.exec<{ used: number }>(
				"SELECT used FROM tool_budgets WHERE session_id = ? AND tool_name = ?",
				sessionId,
				toolName,
			)
			.toArray()[0] as { used: number } | undefined;

		const used = row?.used ?? 0;
		return { allowed: used < budgetLimit, remaining: budgetLimit - used, limit: budgetLimit };
	}

	#consumeBudget(params: Record<string, unknown>): { used: number; remaining: number } {
		const sessionId = String(params.sessionId);
		const toolName = String(params.toolName);
		const budgetLimit = typeof params.budgetLimit === "number" ? params.budgetLimit : 0;

		if (budgetLimit <= 0) return { used: 0, remaining: -1 }; // unlimited, nothing to track

		this.ctx.storage.sql.exec(
			`INSERT INTO tool_budgets (session_id, tool_name, used, budget_limit)
			 VALUES (?, ?, 1, ?)
			 ON CONFLICT(session_id, tool_name) DO UPDATE SET used = used + 1`,
			sessionId,
			toolName,
			budgetLimit,
		);

		const row = this.ctx.storage.sql
			.exec<{ used: number }>(
				"SELECT used FROM tool_budgets WHERE session_id = ? AND tool_name = ?",
				sessionId,
				toolName,
			)
			.toArray()[0] as { used: number };

		return { used: row.used, remaining: budgetLimit - row.used };
	}

	async #getContextForInjection(params: Record<string, unknown>): Promise<{ context: string }> {
		const sessionId = String(params.sessionId);
		const maxChars = params.maxChars != null ? Number(params.maxChars) : CONTEXT_MAX_CHARS;

		const rows = this.ctx.storage.sql
			.exec<{
				session_id: string;
				turn_number: number;
				role: string;
				content: string;
				message_id: number | null;
				token_estimate: number | null;
				created_at: string;
			}>(
				`SELECT session_id, turn_number, role, content, message_id, token_estimate, created_at
				 FROM turns WHERE session_id = ?
				 ORDER BY turn_number DESC, role ASC LIMIT ${MAX_CONTEXT_TURNS * 2}`,
				sessionId,
			)
			.toArray();

		// Reverse so oldest first
		const turns: SessionTurn[] = rows.reverse().map((r) => ({
			session_id: r.session_id,
			turn_number: r.turn_number,
			role: r.role as "user" | "assistant",
			content: r.content,
			message_id: r.message_id ?? undefined,
			token_estimate: r.token_estimate ?? undefined,
			created_at: r.created_at,
		}));

		const context = formatContextForInjection(turns, maxChars);
		return { context };
	}

	/**
	 * Test-only RPC: trigger alarm logic with injectable deps.
	 * Allows tests to provide a mock fetchLlm without needing real API keys.
	 */
	async #triggerAlarm(params: Record<string, unknown>): Promise<AlarmResult> {
		const mockResponse = params.mockLlmResponse as string | undefined;
		const mockFailure = params.mockLlmFailure as boolean | undefined;

		let deps: AlarmDeps | undefined;
		if (mockResponse != null) {
			deps = {
				fetchLlm: async () =>
					new Response(
						JSON.stringify({
							candidates: [{ content: { parts: [{ text: mockResponse }] } }],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					),
			};
		} else if (mockFailure) {
			deps = {
				fetchLlm: async () => new Response("Internal Server Error", { status: 500 }),
			};
		}

		return processAlarmSummary(this.ctx.storage.sql, this.env, deps);
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

// ---------------------------------------------------------------------------
// Alarm logic — extracted for testability (DO alarm() has no parameters)
// ---------------------------------------------------------------------------

const SUMMARY_SYSTEM_PROMPT = `You are a session summarizer. Given the conversation turns below, write a concise diary entry summarizing:
1. What the user asked for (intent/goal)
2. What the agent did (actions taken, tools used)
3. The outcome (success, partial, failure, pending)
4. Any insights or patterns worth remembering

Keep it under 500 words. Output only the summary text, no preamble.`;

export interface AlarmDeps {
	fetchLlm: (url: string, init: RequestInit) => Promise<Response>;
}

const defaultAlarmDeps: AlarmDeps = {
	fetchLlm: (url: string, init: RequestInit) => fetch(url, init),
};

export interface AlarmResult {
	readonly summarized: boolean;
	readonly sessionId: string | null;
	readonly turnsArchived: number;
	readonly error?: string;
}

/**
 * Core alarm logic: find latest session with turns, archive to D1, summarize via LLM, write summary.
 *
 * Memory flush pattern: archive turns to D1 BEFORE any clearing.
 * On LLM failure: still archive turns, log error, don't clear DO state (non-destructive).
 *
 * Exported for direct testing — the DO alarm() delegates here.
 */
export async function processAlarmSummary(
	sql: SqlStorage,
	env: Pick<Env, "DB" | "AI_GATEWAY_BASE" | "GOOGLE_AI_KEY" | "CF_AIG_TOKEN">,
	deps: AlarmDeps = defaultAlarmDeps,
): Promise<AlarmResult> {
	// 1. Find the latest session with turns
	const sessions = sql
		.exec<{ session_id: string; turn_count: number }>(
			`SELECT session_id, turn_count FROM sessions
			 WHERE turn_count > 0 AND summary_status != 'archived'
			 ORDER BY last_activity_at DESC LIMIT 1`,
		)
		.toArray();

	if (sessions.length === 0) {
		console.log("[SessionDO] Alarm fired but no sessions with turns — no-op");
		return { summarized: false, sessionId: null, turnsArchived: 0 };
	}

	// Safe — length > 0 is guarded above
	const sessionId = sessions[0]?.session_id ?? "";
	if (!sessionId) {
		console.error(
			"[SessionDO] Alarm: session row found but session_id is empty/null — data integrity issue",
		);
		return { summarized: false, sessionId: null, turnsArchived: 0 };
	}

	// 2. Read all turns from DO SQLite
	const turns = sql
		.exec<{
			turn_number: number;
			role: string;
			content: string;
			token_estimate: number | null;
			created_at: string;
		}>(
			`SELECT turn_number, role, content, token_estimate, created_at
			 FROM turns WHERE session_id = ?
			 ORDER BY turn_number ASC`,
			sessionId,
		)
		.toArray();

	if (turns.length === 0) {
		console.log(
			`[SessionDO] Session ${sessionId} has turn_count > 0 but no turns in table — no-op`,
		);
		return { summarized: false, sessionId, turnsArchived: 0 };
	}

	// 3. Archive turns to D1 FIRST (memory flush pattern — non-destructive)
	let turnsArchived = 0;
	try {
		const stmt = env.DB.prepare(
			"INSERT OR IGNORE INTO session_turns (session_id, turn_number, role, content, token_estimate, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		const batch = turns.map((t) =>
			stmt.bind(sessionId, t.turn_number, t.role, t.content, t.token_estimate, t.created_at),
		);
		const results = await env.DB.batch(batch);
		turnsArchived = results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
		console.log(`[SessionDO] Archived ${turnsArchived} turns to D1 for session ${sessionId}`);
	} catch (archiveErr) {
		const safeMsg = filterCredentials(
			archiveErr instanceof Error ? archiveErr.message : String(archiveErr),
		);
		console.error(`[SessionDO] Failed to archive turns to D1: ${safeMsg}`);
		// Non-destructive: don't modify DO state, bail out
		return {
			summarized: false,
			sessionId,
			turnsArchived: 0,
			error: `D1 archive failed: ${safeMsg}`,
		};
	}

	// 4. Call Gemini Flash Lite for session summary
	let summary: string | null = null;
	try {
		const turnsText = turns
			.map(
				(t) => `[${t.role.toUpperCase()}] (turn ${t.turn_number}, ${t.created_at}):\n${t.content}`,
			)
			.join("\n\n");

		const userMessage = `Session ID: ${sessionId}\nTurns: ${turns.length}\n\n${turnsText}`;

		const url = `${env.AI_GATEWAY_BASE}/google-ai-studio/v1beta/models/${encodeURIComponent(GEMINI_SUMMARIZATION_MODEL)}:generateContent?key=${env.GOOGLE_AI_KEY}`;
		const response = await deps.fetchLlm(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"cf-aig-authorization": `Bearer ${env.CF_AIG_TOKEN}`,
			},
			body: JSON.stringify({
				contents: [{ role: "user", parts: [{ text: userMessage }] }],
				systemInstruction: {
					parts: [{ text: SUMMARY_SYSTEM_PROMPT }],
				},
				generationConfig: { maxOutputTokens: 2048, temperature: 0.3 },
			}),
		});

		if (!response.ok) {
			const apiErr = await classifyGeminiError(response, GEMINI_SUMMARIZATION_MODEL);
			throw new Error(apiErr.message);
		}

		const data = (await response.json()) as {
			candidates?: Array<{
				content?: { parts?: Array<{ text?: string }> };
			}>;
		};

		const rawSummary = data.candidates?.[0]?.content?.parts?.[0]?.text;
		if (!rawSummary || rawSummary.trim().length === 0) {
			throw new Error("Gemini response missing text content");
		}

		// Invariant #1/#5: scrub credentials + PII before persistence
		summary = scrubPii(filterCredentials(rawSummary.trim()));
	} catch (llmErr) {
		const safeMsg = filterCredentials(llmErr instanceof Error ? llmErr.message : String(llmErr));
		console.error(`[SessionDO] LLM summary failed (turns already archived): ${safeMsg}`);
		// Non-destructive: turns are archived in D1 but no summary written.
		// Don't clear DO state — session can be re-summarized on next alarm.
		return {
			summarized: false,
			sessionId,
			turnsArchived,
			error: `LLM failed: ${safeMsg}`,
		};
	}

	// 5. Write summary to D1 memory_entries with session_id FK
	try {
		const title = `Session summary: ${sessionId}`;
		const now = new Date().toISOString();
		await env.DB.prepare(
			`INSERT OR REPLACE INTO memory_entries (id, source, title, content, content_hash, file_path, source_modified, category, session_id)
			 VALUES (?, 'openclaw', ?, ?, ?, NULL, ?, 'chat', ?)`,
		)
			.bind(`summary-${sessionId}`, title, summary, `summary-${sessionId}`, now, sessionId)
			.run();

		console.log(`[SessionDO] Summary written to D1 for session ${sessionId}`);
	} catch (writeErr) {
		const safeMsg = filterCredentials(
			writeErr instanceof Error ? writeErr.message : String(writeErr),
		);
		console.error(`[SessionDO] Failed to write summary to D1: ${safeMsg}`);
		return {
			summarized: false,
			sessionId,
			turnsArchived,
			error: `D1 summary write failed: ${safeMsg}`,
		};
	}

	// 6. Mark summary_status = 'draft' in DO SQLite
	try {
		sql.exec("UPDATE sessions SET summary_status = 'draft' WHERE session_id = ?", sessionId);
		console.log(`[SessionDO] Session ${sessionId} marked as draft`);
	} catch (statusErr) {
		console.error(
			`[SessionDO] Failed to mark session as draft (D1 archive + summary already written): ${statusErr instanceof Error ? statusErr.message : String(statusErr)}`,
		);
	}

	return { summarized: true, sessionId, turnsArchived };
}
