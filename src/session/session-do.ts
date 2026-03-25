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
import type { Env } from "../types";
import { formatContextForInjection } from "./context-injection";
import { CONTEXT_MAX_CHARS, SUMMARY_ALARM_MS } from "./types";
import type { SessionTurn } from "./types";

// ---------------------------------------------------------------------------
// RPC interface
// ---------------------------------------------------------------------------

interface RpcRequest {
	method: "addTurn" | "getActiveSession" | "lookupTurnSession" | "getContextForInjection";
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
				case "lookupTurnSession":
					return json(await this.#lookupTurnSession(body.params));
				case "getContextForInjection":
					return json(await this.#getContextForInjection(body.params));
				default:
					return json(
						{ error: `Unknown method: ${String((body as { method: string }).method)}` },
						400,
					);
			}
		} catch (err) {
			return json({ error: err instanceof Error ? err.message : String(err) }, 500);
		}
	}

	// -----------------------------------------------------------------------
	// alarm() — stub for Task 5
	// -----------------------------------------------------------------------

	async alarm(): Promise<void> {
		console.log("[SessionDO] Summary alarm fired — stub (full implementation in Task 5)");
	}

	// -----------------------------------------------------------------------
	// RPC methods (private)
	// -----------------------------------------------------------------------

	async #addTurn(params: Record<string, unknown>): Promise<{ ok: true; turnNumber: number }> {
		const sessionId = String(params.sessionId);
		const role = String(params.role) as "user" | "assistant";
		const content = String(params.content);
		const messageId = params.messageId != null ? Number(params.messageId) : null;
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
				 WHERE last_activity_at > datetime('now', '-240 minutes')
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

	async #lookupTurnSession(params: Record<string, unknown>): Promise<{ sessionId: string | null }> {
		const messageId = Number(params.messageId);
		const rows = this.ctx.storage.sql
			.exec<{ session_id: string }>(
				"SELECT session_id FROM turns WHERE message_id = ? LIMIT 1",
				messageId,
			)
			.toArray();

		return { sessionId: rows.length > 0 ? (rows[0]?.session_id ?? null) : null };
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
				 ORDER BY turn_number DESC, role ASC LIMIT 20`,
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
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Placeholder for deferred alarm-based summarization (future task).
 * Called from alarm() after SUMMARY_ALARM_MS of inactivity.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function processAlarmSummary(_sql: SqlStorage, _env: Env): Promise<void> {
	// TODO: implement LLM-based context summarization on alarm
}

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}
