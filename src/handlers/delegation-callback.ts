/**
 * Delegation Callback Handler
 *
 * Called by the container entrypoint after OpenClaw finishes writing response.md
 * to R2. Replaces the old poll-based pattern which was killed by waitUntil()
 * time limits on fetch handlers.
 *
 * Flow:
 *   1. Validate sessionId from request body
 *   2. Read delegation metadata from R2 (chatId, messageId, requestId)
 *   3. Read agent response from R2
 *   4. Handle empty/missing response (timeout fallback — early return)
 *  4b. Detect OC timeout markers ("No reply from agent") — timeout summary + early return
 *   5. Filter credentials (Invariant #1) + scrub PII (Invariant #10)
 *   6. Strip debug JSON lines
 *   7. Refresh typing indicator (~5s Telegram expiry)
 *   8. Send filtered response to Telegram
 *   9. Persist conversation context to R2
 *  10. Audit-log completion
 *
 * Security invariants enforced:
 *   #1 — no credentials in agent-visible output (credential filter on response)
 *   #2 — every callback audited
 *   #4 — session context capped at SESSION_CONTEXT_MAX_BYTES
 *   #5 — credential scan before any R2 context write
 *   #10 — PII scrubbed from outbound Telegram messages
 */

import type { Context } from "hono";
import { z } from "zod";
import type { AiBinding, VectorizeBinding } from "../memory/embeddings";
import { indexEntry } from "../memory/indexer";
import { containsCredential, filterCredentials } from "../security/credential-filter";
import { validateMemoryWrite } from "../security/memory-caps";
import { scrubPii } from "../security/pii-filter";
import { AuditLogger } from "../services/audit-logger";
import { sendTelegramChatAction, sendTelegramMessage, splitAndSend } from "../tools/telegram";
import type { Env, MemoryCategory } from "../types";
import {
	BEHAVIORAL_FILES,
	BEHAVIORAL_SUBDIRS,
	validateWorkspaceEdits,
} from "./workspace-validator";

/** Maximum bytes for persisted session context — Invariant #4 */
const SESSION_CONTEXT_MAX_BYTES = 100_000;

const CallbackBodySchema = z.object({
	sessionId: z.string().regex(/^[a-zA-Z0-9_-]+$/, "Invalid session ID format"),
	exitCode: z.number().optional(),
	errorSummary: z.string().max(1000).optional(),
	workspaceDiff: z.string().max(100_000).optional(),
});

const MetadataSchema = z.object({
	chatId: z.string(),
	messageId: z.number().optional(),
	requestId: z.string(),
	source: z.string(),
	createdAt: z.string().optional(),
});

interface ConversationEntry {
	role: "user" | "assistant";
	content: string;
}

/**
 * Injectable dependencies for testing.
 * vi.mock doesn't work in @cloudflare/vitest-pool-workers — use DI instead.
 */
export interface CallbackDeps {
	sendMessage: typeof sendTelegramMessage.handler;
	sendChatAction: typeof sendTelegramChatAction;
	splitAndSendFn: typeof splitAndSend;
}

const defaultCallbackDeps: CallbackDeps = {
	sendMessage: sendTelegramMessage.handler,
	sendChatAction: sendTelegramChatAction,
	splitAndSendFn: splitAndSend,
};

// ---------------------------------------------------------------------------
// Workspace validation helpers (proactive agency)
// ---------------------------------------------------------------------------

/** Extract workspace diff from callback payload. */
export function extractWorkspaceDiff(payload: Record<string, unknown>): string {
	return typeof payload.workspaceDiff === "string" ? payload.workspaceDiff : "";
}

/** Check if a workspace diff contains changes to behavioral files. */
export function shouldValidateWorkspace(diff: string): boolean {
	if (!diff.trim()) return false;
	return (
		BEHAVIORAL_FILES.some((f) => diff.includes(f)) ||
		BEHAVIORAL_SUBDIRS.some((dir) => diff.includes(dir))
	);
}

export async function handleDelegationCallback(
	c: Context<{ Bindings: Env }>,
	deps: CallbackDeps = defaultCallbackDeps,
): Promise<Response> {
	const auditLogger = new AuditLogger(c.env.DB);

	try {
		// 1. Validate request body
		const body = await c.req.json().catch(() => null);
		const parsed = CallbackBodySchema.safeParse(body);
		if (!parsed.success) {
			return c.json({ error: "Invalid request body", details: parsed.error.issues }, 400);
		}
		const { sessionId, exitCode, errorSummary } = parsed.data;

		// 2. Read delegation metadata from R2
		const metadataKey = `sessions/${sessionId}/current/metadata.json`;
		const metadataObj = await c.env.R2_SESSIONS.get(metadataKey);
		if (!metadataObj) {
			return c.json({ error: "Session metadata not found" }, 404);
		}

		const rawMetadata = await metadataObj.text();
		let metadata: z.infer<typeof MetadataSchema>;
		try {
			metadata = MetadataSchema.parse(JSON.parse(rawMetadata));
		} catch (parseErr) {
			console.error(
				`[delegation-callback] Metadata parse failed for session ${sessionId}: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
			);
			return c.json({ error: "Invalid session metadata" }, 400);
		}

		// 3. Read response from R2
		const responseKey = `sessions/${sessionId}/current/response.md`;
		const responseObj = await c.env.R2_SESSIONS.get(responseKey);
		if (!responseObj) {
			console.warn(`[delegation-callback] Response file not found in R2: ${responseKey}`);
		}
		const rawResponse = responseObj ? await responseObj.text() : "";

		// 4. Handle empty/missing response — use errorSummary from callback payload as fallback
		if (!rawResponse || rawResponse.trim().length === 0) {
			const hasError = exitCode !== undefined && exitCode !== 0;
			const fallbackText =
				hasError && errorSummary
					? scrubPii(filterCredentials(`Container exited with code ${exitCode}:\n${errorSummary}`))
					: "Sorry, I wasn't able to complete your request in time. Please try again.";

			try {
				await deps.sendMessage({ text: fallbackText }, c.env);
			} catch (sendErr) {
				console.error(
					`[delegation-callback] Failed to send timeout notification: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
				);
			}

			await auditLogger.logBestEffort({
				request_id: metadata.requestId,
				action: hasError ? "telegram_delegation_error" : "telegram_delegation_timeout",
				actor: `telegram:${metadata.chatId}`,
				details: JSON.stringify({ sessionId, exitCode, errorSummary: errorSummary?.slice(0, 200) }),
			});

			return c.json({ ok: true, status: hasError ? "error" : "timeout" });
		}

		// 4b. Detect OC timeout markers — short non-empty strings that indicate budget exhaustion.
		// "No reply from agent" = OC's stdout when agent loop ends without text response.
		// "NO_REPLY" = OC internal token emitted on timeout (filtered from final output).
		const TIMEOUT_MARKERS = ["No reply from agent", "NO_REPLY"];
		const trimmedResponse = rawResponse.trim();
		const isTimeoutMarker =
			trimmedResponse.length < 50 && TIMEOUT_MARKERS.some((m) => trimmedResponse.startsWith(m));

		if (isTimeoutMarker) {
			const fallbackText = await buildTimeoutSummary(c.env);

			try {
				await deps.splitAndSendFn({ text: fallbackText }, c.env, deps.sendMessage);
			} catch (sendErr) {
				console.error(
					`[delegation-callback] Failed to send timeout marker notification: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
				);
			}

			// Store timeout summary in SessionDO for session continuity
			try {
				const doId = c.env.SESSIONS_DO.idFromName(metadata.chatId);
				const stub = c.env.SESSIONS_DO.get(doId);
				await stub.fetch(
					new Request("https://do/rpc", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							method: "addTurn",
							params: { sessionId, role: "assistant", content: fallbackText },
						}),
					}),
				);
			} catch (doErr) {
				console.warn(
					`[delegation-callback] SessionDO addTurn (timeout) failed (non-fatal): ${doErr instanceof Error ? doErr.message : String(doErr)}`,
				);
			}

			await auditLogger.logBestEffort({
				request_id: metadata.requestId,
				action: "telegram_delegation_timeout_marker",
				actor: `telegram:${metadata.chatId}`,
				details: JSON.stringify({
					sessionId,
					marker: trimmedResponse.slice(0, 50),
				}),
			});

			return c.json({ ok: true, status: "timeout_marker" });
		}

		// 5. Filter credentials (Invariant #1) + scrub PII (Invariant #10)
		let safeResponse = scrubPii(filterCredentials(rawResponse));

		// 6. Strip debug JSON log lines from container images that leak stderr
		if (safeResponse.startsWith('{"time":') || safeResponse.startsWith('{"level":')) {
			const lines = safeResponse.split("\n");
			const nonJsonLines = lines.filter((l) => !l.startsWith("{") || !l.includes('"subsystem"'));
			safeResponse =
				nonJsonLines.join("\n").trim() ||
				"Agent processed the request but the response was filtered. Please try again.";
		}

		// 7. Refresh typing indicator — Telegram expires typing after ~5s; container may take minutes
		// Defense-in-depth: .catch() guards against DI implementations that may throw
		await deps.sendChatAction(c.env).catch((err) => {
			console.warn(
				`[delegation-callback] Typing indicator failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		});

		// 8. Send filtered response to Telegram as multi-message (up to 5 x 4096 chars)
		// No parseMode — agent responses may contain Markdown-conflicting chars
		// splitAndSend handles chunking, per-chunk credential/PII filtering, and 200ms delay
		try {
			await deps.splitAndSendFn({ text: safeResponse }, c.env, deps.sendMessage);
		} catch (sendErr) {
			console.error(
				`[delegation-callback] Telegram delivery failed: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
			);
			// Continue to persist context + diary even if Telegram delivery fails
		}

		// Store assistant turn in SessionDO (best-effort, non-fatal)
		try {
			const doId = c.env.SESSIONS_DO.idFromName(metadata.chatId);
			const stub = c.env.SESSIONS_DO.get(doId);
			const doRes = await stub.fetch(
				new Request("https://do/rpc", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						method: "addTurn",
						params: { sessionId, role: "assistant", content: safeResponse },
					}),
				}),
			);
			if (!doRes.ok) {
				const body = await doRes.text().catch(() => "");
				console.warn(`[delegation-callback] SessionDO addTurn returned ${doRes.status}: ${body}`);
			}
		} catch (doErr) {
			console.warn(
				`[delegation-callback] SessionDO addTurn failed (non-fatal): ${doErr instanceof Error ? doErr.message : String(doErr)}`,
			);
		}

		// 8b. Post-edit workspace validation (proactive agency)
		const workspaceDiff = extractWorkspaceDiff(parsed.data as Record<string, unknown>);
		if (shouldValidateWorkspace(workspaceDiff)) {
			// H3: Separate try/catch — LLM validation (fail-open) vs revert (security-critical)
			let validation: Awaited<ReturnType<typeof validateWorkspaceEdits>> | null = null;

			// --- LLM validation call (fail-open to flagged) ---
			try {
				const llmCall = async (prompt: string) => {
					const resp = await fetch(
						`${c.env.AI_GATEWAY_BASE}/google-ai-studio/v1beta/models/gemini-2.0-flash-lite:generateContent?key=${c.env.GOOGLE_AI_KEY}`,
						{
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								"cf-aig-authorization": `Bearer ${c.env.CF_AIG_TOKEN}`,
							},
							body: JSON.stringify({
								contents: [{ role: "user", parts: [{ text: prompt }] }],
								generationConfig: { maxOutputTokens: 1024, temperature: 0.2 },
							}),
						},
					);
					// H2: Check HTTP status before parsing body
					if (!resp.ok) {
						const errorBody = await resp.text().catch(() => "");
						throw new Error(`LLM validation HTTP ${resp.status}: ${errorBody.slice(0, 200)}`);
					}
					const data = (await resp.json()) as {
						candidates?: Array<{
							content?: { parts?: Array<{ text?: string }> };
						}>;
					};
					return (
						data.candidates?.[0]?.content?.parts?.[0]?.text ?? "FLAG: LLM returned empty response"
					);
				};

				validation = await validateWorkspaceEdits(workspaceDiff, llmCall);
			} catch (llmErr) {
				// M: filterCredentials on error to prevent GOOGLE_AI_KEY leak
				const rawMsg = llmErr instanceof Error ? llmErr.message : String(llmErr);
				const safeMsg = filterCredentials(rawMsg);
				console.error(
					`[delegation-callback] Workspace LLM validation failed (flagging): ${safeMsg}`,
				);
				// Fail-open: treat LLM errors as flagged
				validation = {
					outcome: "flagged" as const,
					reason: `LLM validation error: ${safeMsg.slice(0, 200)}. Edit kept but flagged for review.`,
					filesAffected: [],
				};
			}

			// --- Revert operation (security-critical — separate try/catch) ---
			if (validation.outcome === "reverted") {
				try {
					// C4: Track reverted vs failed files separately
					const revertedFiles: string[] = [];
					const failedFiles: string[] = [];

					for (const file of validation.filesAffected) {
						const snapshotKey = `workspace-snapshots/${sessionId}/${file}`;
						const snapshot = await c.env.R2_WORKSPACE.get(snapshotKey);
						if (snapshot) {
							await c.env.R2_WORKSPACE.put(`workspace/${file}`, await snapshot.text());
							revertedFiles.push(file);
						} else {
							failedFiles.push(file);
							// C4: SECURITY warning for missing snapshots
							console.warn(
								`[delegation-callback] SECURITY: Missing snapshot for revert — file: ${file}, session: ${sessionId}`,
							);
						}
					}

					// M: Apply credential/PII filtering to reason before Telegram message
					const safeReason = scrubPii(filterCredentials(validation.reason));

					// C4: Include failed files in Telegram message
					let revertMsg = `Workspace edit reverted\nReverted: ${revertedFiles.join(", ") || "(none)"}`;
					if (failedFiles.length > 0) {
						revertMsg += `\nFailed to revert (missing snapshot): ${failedFiles.join(", ")}`;
					}
					revertMsg += `\nReason: ${safeReason}`;

					await deps.sendMessage({ text: revertMsg }, c.env);

					// C4: Audit failed reverts
					if (failedFiles.length > 0) {
						await auditLogger.logBestEffort({
							request_id: metadata.requestId,
							action: "workspace_revert_incomplete",
							actor: "worker",
							details: JSON.stringify({
								sessionId,
								revertedFiles,
								failedFiles,
							}),
						});
					}
				} catch (revertErr) {
					// H3: Security-critical — audit and notify on failure
					const rawMsg = revertErr instanceof Error ? revertErr.message : String(revertErr);
					const safeMsg = filterCredentials(rawMsg);
					console.error(`[delegation-callback] SECURITY: Workspace revert FAILED: ${safeMsg}`);
					await auditLogger.logBestEffort({
						request_id: metadata.requestId,
						action: "workspace_revert_failed",
						actor: "worker",
						details: JSON.stringify({
							sessionId,
							error: safeMsg.slice(0, 500),
							files: validation.filesAffected,
						}),
					});
					try {
						await deps.sendMessage(
							{
								text: `SECURITY: Workspace revert failed for session ${sessionId}. Manual review required.`,
							},
							c.env,
						);
					} catch {
						// Last resort — revert notification itself failed
					}
				}
			} else if (validation.outcome === "flagged") {
				// M: Apply credential/PII filtering to reason
				const safeReason = scrubPii(filterCredentials(validation.reason));
				try {
					await deps.sendMessage(
						{
							text: `Workspace edit flagged for review\nFiles: ${validation.filesAffected.join(", ")}\nReason: ${safeReason}`,
						},
						c.env,
					);
				} catch {
					// Best-effort notification
				}
			} else if (validation.filesAffected.length > 0) {
				// M: Apply credential/PII filtering to reason
				const safeReason = scrubPii(filterCredentials(validation.reason));
				try {
					await deps.sendMessage(
						{
							text: `OC updated: ${validation.filesAffected.join(", ")} — ${safeReason}`,
						},
						c.env,
					);
				} catch {
					// Best-effort notification
				}
			}

			await auditLogger.logBestEffort({
				request_id: metadata.requestId,
				action: "workspace_validation",
				actor: "worker",
				details: JSON.stringify({
					sessionId,
					outcome: validation.outcome,
					files: validation.filesAffected,
					reason: validation.reason.slice(0, 200),
				}),
			});
		}

		// 9. Persist conversation context
		await persistContext(c.env.R2_SESSIONS, sessionId, metadata, safeResponse, auditLogger);

		// 9b. Fallback diary: if OC didn't call mem_observe, generate a basic diary entry
		await generateFallbackDiary(c.env, sessionId, metadata.requestId, safeResponse, auditLogger);

		// 10. Audit completion
		await auditLogger.logBestEffort({
			request_id: metadata.requestId,
			action: "telegram_delegation_complete",
			actor: `telegram:${metadata.chatId}`,
			details: JSON.stringify({
				sessionId,
				outputLength: rawResponse.length,
			}),
		});

		return c.json({ ok: true });
	} catch (error) {
		const rawMessage = error instanceof Error ? error.message : "Unknown error";
		const safeMessage = scrubPii(filterCredentials(rawMessage));
		console.error(`[delegation-callback] Error: ${safeMessage}`);

		await auditLogger.logBestEffort({
			request_id: crypto.randomUUID(),
			action: "telegram_delegation_callback_error",
			actor: "system",
			details: JSON.stringify({ error: safeMessage }),
		});

		// Best-effort user notification
		try {
			await deps.sendMessage(
				{
					text: "Sorry, something went wrong processing your request. Please try again.",
				},
				c.env,
			);
		} catch (notifyErr) {
			console.error(
				`[delegation-callback] Best-effort error notification also failed: ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}`,
			);
		}

		return c.json({ error: "Internal server error" }, 500);
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function persistContext(
	r2: R2Bucket,
	sessionId: string,
	metadata: z.infer<typeof MetadataSchema>,
	safeResponse: string,
	auditLogger: AuditLogger,
): Promise<void> {
	try {
		// Read prompt for context
		const promptKey = `sessions/${sessionId}/current/prompt.md`;
		const promptObj = await r2.get(promptKey);
		const promptText = promptObj ? await promptObj.text() : "";

		// Load existing context
		const contextKey = `sessions/${sessionId}/context.json`;
		const contextObj = await r2.get(contextKey);
		let context: ConversationEntry[] = [];
		if (contextObj) {
			try {
				const parsed = JSON.parse(await contextObj.text()) as unknown;
				if (Array.isArray(parsed)) {
					context = parsed as ConversationEntry[];
				}
			} catch (jsonErr) {
				console.warn(
					`[delegation-callback] Corrupted context.json for session ${sessionId} — resetting: ${jsonErr instanceof Error ? jsonErr.message : String(jsonErr)}`,
				);
				context = [];
			}
		}

		// Append new entries
		if (promptText) {
			context.push({ role: "user", content: promptText });
		}
		context.push({ role: "assistant", content: safeResponse });

		// Truncate to cap (Invariant #4)
		context = truncateContext(context, SESSION_CONTEXT_MAX_BYTES);
		const contextJson = JSON.stringify(context);

		// Validate write size (Invariant #4)
		const capCheck = validateMemoryWrite(contextJson);
		if (!capCheck.allowed) {
			console.warn(`[delegation-callback] Context exceeds memory cap for ${sessionId}`);
			return;
		}

		// Credential scan (Invariant #5)
		if (containsCredential(contextJson)) {
			await auditLogger.logBestEffort({
				request_id: metadata.requestId,
				action: "telegram_delegation_credential_blocked",
				actor: `telegram:${metadata.chatId}`,
				details: JSON.stringify({ sessionId, reason: "credential detected in context" }),
			});
			return;
		}

		await r2.put(contextKey, contextJson);
	} catch (err) {
		console.error(
			`[delegation-callback] Context persistence failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		await auditLogger.logBestEffort({
			request_id: metadata.requestId,
			action: "telegram_delegation_context_persistence_failed",
			actor: `telegram:${metadata.chatId}`,
			details: JSON.stringify({
				sessionId,
				error: err instanceof Error ? err.message : String(err),
			}),
		});
	}
}

/**
 * Truncates conversation context to stay within the byte cap.
 * Drops the oldest user+assistant pairs first (FIFO eviction).
 */
function truncateContext(context: ConversationEntry[], maxBytes: number): ConversationEntry[] {
	let working = [...context];
	let encoded = new TextEncoder().encode(JSON.stringify(working)).length;

	while (encoded > maxBytes && working.length >= 2) {
		working = working.slice(2);
		encoded = new TextEncoder().encode(JSON.stringify(working)).length;
	}

	if (encoded > maxBytes && working.length > 0) {
		working = [];
	}

	return working;
}

/**
 * Fallback diary generation — if OC didn't call mem_observe during the session,
 * generate a basic diary entry from the prompt+response and index it to D1.
 *
 * Checks the audit log for any `mem_observe` action in this session.
 * If none found, creates a summary diary entry (best-effort, non-blocking).
 */
async function generateFallbackDiary(
	env: Env,
	sessionId: string,
	requestId: string,
	safeResponse: string,
	auditLogger: AuditLogger,
): Promise<void> {
	try {
		// Check if OC already called mem_observe recently (last 15 minutes).
		// mem_observe generates its own request_id (not the session's), so we use
		// a time-window correlation instead of request_id matching.
		const memObserveCheck = await env.DB.prepare(
			"SELECT COUNT(*) as count FROM audit_log WHERE action = 'mem_observe' AND timestamp > datetime('now', '-15 minutes')",
		).first<{ count: number }>();

		if (memObserveCheck && memObserveCheck.count > 0) {
			return; // OC wrote its own diary — no fallback needed
		}

		// Read prompt for context
		const promptKey = `sessions/${sessionId}/current/prompt.md`;
		const promptObj = await env.R2_SESSIONS.get(promptKey);
		const promptText = promptObj ? await promptObj.text() : "";

		// Generate a basic diary title from the first line of the prompt
		const firstLine = (promptText || safeResponse).split("\n")[0]?.trim() ?? "Session activity";
		const title = `Fallback diary: ${firstLine.slice(0, 150)}`;

		// Compose content from prompt summary + response summary
		const promptSummary = promptText ? promptText.slice(0, 500) : "(no prompt available)";
		const responseSummary = safeResponse.slice(0, 1000);
		const content = `## Prompt\n${promptSummary}\n\n## Response Summary\n${responseSummary}\n\n---\n*Auto-generated fallback — OC did not call mem_observe this session.*`;

		// Determine category based on source (cron = briefing, telegram = chat)
		const metadataKey = `sessions/${sessionId}/current/metadata.json`;
		const metadataObj = await env.R2_SESSIONS.get(metadataKey);
		let category: MemoryCategory = "project";
		if (metadataObj) {
			try {
				const meta = JSON.parse(await metadataObj.text()) as Record<string, unknown>;
				category = meta.source === "telegram" ? "chat" : "briefing";
			} catch (parseErr) {
				console.warn(
					`[delegation-callback] Metadata parse failed for category detection in session ${sessionId}: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
				);
			}
		}

		await indexEntry(
			env.DB,
			{
				source: "openclaw",
				title,
				content,
				filePath: null,
				sourceModified: new Date().toISOString(),
				category,
			},
			(env as Record<string, unknown>).AI as AiBinding | undefined,
			(env as Record<string, unknown>).VECTORIZE as VectorizeBinding | undefined,
		);

		await auditLogger.logBestEffort({
			request_id: requestId,
			action: "fallback_diary_generated",
			actor: "worker",
			details: JSON.stringify({ sessionId, category, titleLength: title.length }),
		});
	} catch (err) {
		// Best-effort — don't fail the callback if diary generation fails
		console.error(
			`[delegation-callback] Fallback diary generation failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/**
 * Build a descriptive timeout summary from recent audit log entries.
 * Uses a 15-minute time window (not sessionId) because sessionId is not stored
 * in audit details for mcp_tool_call or llm_proxy_request entries — same
 * correlation pattern as generateFallbackDiary.
 */
async function buildTimeoutSummary(env: Env): Promise<string> {
	try {
		const recentEntries = await env.DB.prepare(
			`SELECT action, details, timestamp FROM audit_log
			 WHERE timestamp > datetime('now', '-15 minutes')
			 AND action IN ('mcp_tool_call', 'llm_proxy_request', 'llm_proxy_stream_success', 'llm_proxy_success')
			 ORDER BY id DESC LIMIT 20`,
		).all<{ action: string; details: string; timestamp: string }>();

		const rows = recentEntries.results ?? [];

		const toolCalls = rows.filter((r) => r.action === "mcp_tool_call");
		const llmCalls = rows.filter(
			(r) => r.action === "llm_proxy_request" || r.action === "llm_proxy_success",
		);

		let lastToolInfo = "";
		const firstToolCall = toolCalls[0];
		if (firstToolCall) {
			try {
				const lastTool = JSON.parse(firstToolCall.details) as {
					tool?: string;
					args?: Record<string, unknown>;
				};
				const toolName = lastTool.tool ?? "unknown";
				const url = lastTool.args?.url ?? lastTool.args?.query ?? "";
				lastToolInfo = url ? `${toolName} on ${String(url).slice(0, 80)}` : toolName;
			} catch {
				lastToolInfo = "unknown tool";
			}
		}

		let elapsedInfo = "";
		const oldestRow = rows[rows.length - 1];
		const newestRow = rows[0];
		if (rows.length >= 2 && oldestRow && newestRow) {
			const first = new Date(oldestRow.timestamp).getTime();
			const last = new Date(newestRow.timestamp).getTime();
			const elapsedMin = Math.round((last - first) / 60_000);
			if (elapsedMin > 0) {
				elapsedInfo = ` over ${elapsedMin} minute${elapsedMin > 1 ? "s" : ""}`;
			}
		}

		const parts = [
			`Task timed out. The agent made ${toolCalls.length} tool call${toolCalls.length !== 1 ? "s" : ""} and ${llmCalls.length} LLM call${llmCalls.length !== 1 ? "s" : ""}${elapsedInfo}.`,
		];

		if (lastToolInfo) {
			parts.push(`Last action: ${lastToolInfo}`);
		}

		parts.push("Try breaking this into smaller requests.");

		return scrubPii(filterCredentials(parts.join("\n")));
	} catch (err) {
		console.error(
			`[delegation-callback] Failed to build timeout summary: ${err instanceof Error ? err.message : String(err)}`,
		);
		return "Task timed out before completing. Try breaking this into smaller requests.";
	}
}
