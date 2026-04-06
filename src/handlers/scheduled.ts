/**
 * Scheduled Briefing Pipeline — OpenClaw-driven
 *
 * CF Cron trigger -> load skill -> refresh Google token ->
 * write prompt to R2 -> spawn container (OpenClaw runs autonomously) ->
 * poll R2 for response -> filter credentials + PII -> split & send via Telegram.
 *
 * Security Invariants maintained:
 *   #1 — filterCredentials() on full response, then splitAndSend() per-chunk (defense-in-depth)
 *   #2 — every stage audited in D1 via AuditLogger
 *   #9 — rate limiting delegated to AI Gateway; one concurrent session
 *   #10 — scrubPii() redacts PII patterns (SSN, phone, email) from outbound messages
 *   #11 — container onActivityExpired() self-extends while agent is running (2h hard cap); poll timeout (5 min) bounds scheduled session wait
 */

import type { OpenClawContainerEnv } from "../container/openclaw-container";
import {
	ACTIVE_CONTAINER_KV_KEY,
	CONTAINER_TTL_SECONDS,
	createOpenClawContainer,
} from "../container/openclaw-container";
import { buildContextEnrichment } from "../handlers/context-enrichment";
import { BEHAVIORAL_FILES } from "../handlers/workspace-validator";
import type { AiBinding, VectorizeBinding } from "../memory/embeddings";
import { updateMemoryHotCache } from "../memory/hot-cache";
import { indexR2Files } from "../memory/indexer";
import { requestConfirmation } from "../security/confirmation-gate";
import { filterCredentials } from "../security/credential-filter";
import { scrubPii } from "../security/pii-filter";
import { AuditLogger } from "../services/audit-logger";
import { refreshReadOnlyToken } from "../services/google-oauth";
import { POLL_INTERVAL_MS, POLL_TIMEOUT_MS, pollForResponse } from "../services/poll-response";
import { loadSkillContext } from "../skills/loader";
import { PROACTIVE_MODE_KV_KEY } from "../tools/proactive-mode";
import { sendTelegramMessage, splitAndSend } from "../tools/telegram";
import type { Env } from "../types";

// UTC hours at which the quick-scan cron fires.
// During EDT (Mar-Nov): maps to 2 PM ET.
// During EST (Nov-Mar): maps to 1 PM ET.
// Only UTC 18 is reachable with the 6-hourly cron (0 */6 * * *).
const QUICK_SCAN_UTC_HOURS: readonly number[] = [18];

// ---------------------------------------------------------------------------
// Pre-session workspace snapshot — saves behavioral files to R2 so the
// delegation callback can revert suspicious edits (proactive agency).
// ---------------------------------------------------------------------------

/** Snapshot behavioral workspace files to R2 before session start (rollback target). */
export async function snapshotBehavioralFiles(r2: R2Bucket, sessionId: string): Promise<void> {
	for (const file of BEHAVIORAL_FILES) {
		try {
			const obj = await r2.get(`workspace/${file}`);
			if (obj) {
				const content = await obj.text();
				await r2.put(`workspace-snapshots/${sessionId}/${file}`, content);
			}
		} catch (err) {
			console.warn(
				`[scheduled] snapshotBehavioralFiles failed for ${file} (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
}

// ---------------------------------------------------------------------------
// Scheduled task dispatch types and helpers
// ---------------------------------------------------------------------------

export interface ScheduledTaskRow {
	readonly id: string;
	readonly summary: string;
	readonly trigger_at: string;
	readonly recurrence: "once" | "daily" | "weekly" | null;
	readonly skill: string | null;
	readonly tools: string | null;
	readonly status: "pending" | "approved" | "executed" | "cancelled" | "expired";
	readonly created_by_session: string;
	readonly created_at: string;
}

/** Query D1 for tasks that are approved and due for execution. */
export async function queryDueTasks(db: D1Database): Promise<ScheduledTaskRow[]> {
	const result = await db
		.prepare(
			"SELECT * FROM scheduled_tasks WHERE status = 'approved' AND trigger_at <= datetime('now')",
		)
		.bind()
		.all<ScheduledTaskRow>();
	return result.results;
}

/** Compute next trigger time for a recurring task. */
export function nextTriggerAt(currentTrigger: string, recurrence: string): string {
	const date = new Date(currentTrigger);
	switch (recurrence) {
		case "daily":
			date.setDate(date.getDate() + 1);
			break;
		case "weekly":
			date.setDate(date.getDate() + 7);
			break;
		default:
			throw new Error(`Unknown recurrence type: ${recurrence}`);
	}
	return date.toISOString();
}

type SpawnFn = (params: {
	summary: string;
	skill: string | null;
	tools: string[] | null;
	sessionId: string;
}) => Promise<void>;

/** Execute a scheduled task: dispatch to container, mark executed, handle recurrence.
 *  Returns the next recurring task ID if one was created (null otherwise). */
export async function executeScheduledTask(
	task: ScheduledTaskRow,
	db: D1Database,
	spawn: SpawnFn,
): Promise<string | null> {
	const sessionId = `scheduled-${task.id}-${Date.now()}`;
	const tools = task.tools ? (JSON.parse(task.tools) as string[]) : null;

	await spawn({ summary: task.summary, skill: task.skill, tools, sessionId });

	const now = new Date().toISOString();
	await db
		.prepare("UPDATE scheduled_tasks SET status = 'executed', executed_at = ? WHERE id = ?")
		.bind(now, task.id)
		.run();

	// Create next instance for recurring tasks — requires re-approval each cycle (Invariant #3)
	if (task.recurrence && task.recurrence !== "once") {
		const nextId = `sched-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
		const nextTrigger = nextTriggerAt(task.trigger_at, task.recurrence);
		await db
			.prepare(
				`INSERT INTO scheduled_tasks (id, summary, trigger_at, recurrence, skill, tools, status, created_by_session, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
			)
			.bind(
				nextId,
				task.summary,
				nextTrigger,
				task.recurrence,
				task.skill,
				task.tools,
				task.created_by_session,
				now,
			)
			.run();
		return nextId;
	}
	return null;
}

/**
 * Reconcile pending scheduled tasks whose confirmations have been resolved.
 * Promotes 'pending' → 'approved' when user approves, or marks 'cancelled' on deny/expiry.
 * Called at the start of each hourly cron run.
 */
export async function reconcilePendingTasks(db: D1Database): Promise<number> {
	const pendingTasks = await db
		.prepare(
			"SELECT id, confirmation_id FROM scheduled_tasks WHERE status = 'pending' AND confirmation_id IS NOT NULL",
		)
		.bind()
		.all<{ id: string; confirmation_id: string }>();

	if (pendingTasks.results.length === 0) return 0;

	let promoted = 0;
	for (const task of pendingTasks.results) {
		const conf = await db
			.prepare("SELECT status FROM pending_confirmations WHERE id = ?")
			.bind(task.confirmation_id)
			.first<{ status: string }>();

		if (!conf) continue;

		const now = new Date().toISOString();
		if (conf.status === "approved") {
			await db
				.prepare("UPDATE scheduled_tasks SET status = 'approved' WHERE id = ?")
				.bind(task.id)
				.run();
			promoted++;
		} else if (conf.status === "denied" || conf.status === "expired") {
			await db
				.prepare("UPDATE scheduled_tasks SET status = 'cancelled', cancelled_at = ? WHERE id = ?")
				.bind(now, task.id)
				.run();
		}
		// 'pending' confirmations — leave task as-is, check again next cron run
	}
	return promoted;
}

/**
 * Send Telegram re-approval request for a recurring task's next instance.
 * Links the confirmation to the scheduled task via confirmation_id column.
 */
async function sendRecurringConfirmation(
	env: Record<string, unknown>,
	db: D1Database,
	taskId: string,
	taskSummary: string,
	nextTrigger: string,
	recurrence: string,
): Promise<void> {
	const confirmation = await requestConfirmation(env, {
		toolName: "schedule_task",
		args: {
			summary: taskSummary,
			trigger_at: nextTrigger,
			recurrence,
			_recurring_reapproval: true,
		},
		requestId: `recurring-${taskId}`,
		sessionId: `recurring-${taskId}`,
	});

	// Link confirmation to scheduled task so reconcilePendingTasks can promote it
	await db
		.prepare("UPDATE scheduled_tasks SET confirmation_id = ? WHERE id = ?")
		.bind(confirmation.confirmationId, taskId)
		.run();
}

// ---------------------------------------------------------------------------
// Proactive D1 alerts — stale board tasks + overdue scheduled tasks
// ---------------------------------------------------------------------------

export async function checkProactiveAlerts(
	env: Pick<Env, "DB" | "KV" | "TELEGRAM_BOT_TOKEN" | "TELEGRAM_CHAT_ID">,
	deps?: {
		sendTelegram?: (text: string, env: Record<string, unknown>) => Promise<void>;
	},
): Promise<{ alertsSent: boolean; reason?: string }> {
	try {
		// KV toggle — skip when agent has paused proactive mode (fail-open on KV error)
		let mode: string | null = null;
		try {
			mode = await env.KV.get(PROACTIVE_MODE_KV_KEY);
		} catch (kvErr) {
			console.error(
				`[scheduled] checkProactiveAlerts KV gate check failed (defaulting to active): ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
			);
		}
		if (mode === "paused") {
			return { alertsSent: false, reason: "paused" };
		}

		// Rate limit check — one alert per hour window
		const now = new Date();
		const hourKey = `proactive-alert:${now.toISOString().slice(0, 13).replace("T", "-")}`;
		const existing = await env.KV.get(hourKey);
		if (existing) {
			return { alertsSent: false, reason: "rate-limited" };
		}

		// Query stale critical/high board tasks (no update in 3+ days)
		let staleTasks: Array<{ id: string; title: string; column: string; updated_at: string }> = [];
		try {
			const staleResult = await env.DB.prepare(
				`SELECT id, title, "column", updated_at FROM board_tasks
				 WHERE "column" IN ('critical', 'high')
				 AND updated_at < datetime('now', '-3 days')
				 AND done_at IS NULL
				 LIMIT 5`,
			)
				.bind()
				.all<{ id: string; title: string; column: string; updated_at: string }>();
			staleTasks = staleResult.results;
		} catch (staleErr) {
			console.error(
				`[scheduled] checkProactiveAlerts stale tasks query failed (non-fatal): ${staleErr instanceof Error ? staleErr.message : String(staleErr)}`,
			);
		}

		// Query overdue scheduled tasks (approved but 2+ hours past trigger)
		let overdueTasks: Array<{ id: string; summary: string; trigger_at: string }> = [];
		try {
			const overdueResult = await env.DB.prepare(
				`SELECT id, summary, trigger_at FROM scheduled_tasks
				 WHERE status = 'approved'
				 AND trigger_at < datetime('now', '-2 hours')
				 LIMIT 5`,
			)
				.bind()
				.all<{ id: string; summary: string; trigger_at: string }>();
			overdueTasks = overdueResult.results;
		} catch (overdueErr) {
			console.error(
				`[scheduled] checkProactiveAlerts overdue tasks query failed (non-fatal): ${overdueErr instanceof Error ? overdueErr.message : String(overdueErr)}`,
			);
		}

		if (staleTasks.length === 0 && overdueTasks.length === 0) {
			return { alertsSent: false, reason: "no-alerts" };
		}

		// Compose message
		const lines: string[] = ["Proactive alert:"];

		if (staleTasks.length > 0) {
			lines.push("", "Stale board tasks (no update in 3+ days):");
			for (const t of staleTasks) {
				lines.push(`- ${t.title} (${t.column})`);
			}
		}

		if (overdueTasks.length > 0) {
			lines.push("", "Overdue scheduled tasks:");
			for (const t of overdueTasks) {
				lines.push(`- ${t.summary} (was due ${t.trigger_at})`);
			}
		}

		const rawMessage = lines.join("\n");
		const safeMessage = scrubPii(filterCredentials(rawMessage));

		// Send via Telegram
		const sendFn = deps?.sendTelegram;
		if (sendFn) {
			await sendFn(safeMessage, env as unknown as Record<string, unknown>);
		} else {
			await sendTelegramMessage.handler({ text: safeMessage }, env);
		}

		// Audit the alert (Invariant #2)
		try {
			const auditLogger = new AuditLogger(env.DB);
			await auditLogger.logBestEffort({
				request_id: crypto.randomUUID(),
				action: "proactive_alert_sent",
				actor: "worker",
				details: JSON.stringify({
					staleTasks: staleTasks.length,
					overdueTasks: overdueTasks.length,
				}),
			});
		} catch {
			/* audit failure is non-fatal — alert was already sent */
		}

		// Set KV rate-limit key with 2h TTL
		await env.KV.put(hourKey, "1", { expirationTtl: 7200 });

		return { alertsSent: true };
	} catch (err) {
		console.error(
			`[scheduled] checkProactiveAlerts failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
		);
		return { alertsSent: false, reason: "error" };
	}
}

// ---------------------------------------------------------------------------
// Quick-scan cron — lightweight proactive container session at key hours
// ---------------------------------------------------------------------------

export async function handleQuickScan(env: Env, _ctx: ExecutionContext): Promise<void> {
	try {
		// Hour gate — only run at UTC 18 (2 PM ET)
		const currentHour = new Date().getUTCHours();
		if (!QUICK_SCAN_UTC_HOURS.includes(currentHour)) return;

		// KV toggle — skip when agent has paused proactive mode (fail-open on KV error)
		let mode: string | null = null;
		try {
			mode = await env.KV.get(PROACTIVE_MODE_KV_KEY);
		} catch (kvErr) {
			console.error(
				`[scheduled] handleQuickScan KV gate check failed (defaulting to active): ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
			);
		}
		if (mode === "paused") {
			console.log("[scheduled] handleQuickScan skipped — proactive mode paused");
			return;
		}

		// KV dedup — prevent duplicate runs in the same hour window
		const dedupKey = `quick-scan:${new Date().toISOString().slice(0, 13).replace("T", "-")}`;
		const existing = await env.KV.get(dedupKey);
		if (existing) return;

		const sessionId = `scheduled-quickscan-${Date.now()}`;
		const auditLogger = new AuditLogger(env.DB);

		// Audit dispatch BEFORE container spawn (Invariant #2 — if spawn throws, audit trail exists)
		await auditLogger.logBestEffort({
			request_id: crypto.randomUUID(),
			action: "quick_scan_dispatch",
			actor: "worker",
			details: JSON.stringify({ sessionId, hour: currentHour }),
		});

		// Load skill context for proactive-check
		const skill = await loadSkillContext("proactive-check", env.KV, env.R2_SKILLS);

		// Build prompt
		const promptContent = skill.prompt ?? "Proactive check";
		const markedPrompt = `## Session type\nscheduled-task (Worker-triggered — execute the task below)\n\n${promptContent}\n\n## Task\nQuick scan: Check Jira for tickets assigned to Chief that are overdue or stale (>3 days no update). Check calendar for conflicts in next 4 hours. Check inbox for urgent emails from VIPs. Alert via Telegram ONLY if actionable — stay completely silent otherwise.`;
		await env.R2_SESSIONS.put(`sessions/${sessionId}/current/prompt.md`, markedPrompt);

		// Snapshot behavioral workspace files before session (rollback target)
		await snapshotBehavioralFiles(env.R2_WORKSPACE, sessionId);

		// Write metadata for delegation callback
		await env.R2_SESSIONS.put(
			`sessions/${sessionId}/current/metadata.json`,
			JSON.stringify({
				chatId: env.TELEGRAM_CHAT_ID,
				requestId: crypto.randomUUID(),
				source: "scheduled",
				sessionType: "scheduled-task",
				createdAt: new Date().toISOString(),
			}),
		);

		// Refresh short-lived Google read-only token for container
		const googleToken = await refreshReadOnlyToken({
			clientId: env.GOOGLE_CLIENT_ID,
			clientSecret: env.GOOGLE_CLIENT_SECRET,
			refreshToken: env.GOOGLE_REFRESH_TOKEN_READONLY,
		});

		// Build container env (same as executeScheduledTask pattern)
		const containerEnv: OpenClawContainerEnv = {
			CONTAINERS: env.CONTAINERS,
			R2_SKILLS: env.R2_SKILLS,
			R2_SESSIONS: env.R2_SESSIONS,
			SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
			WORKER_URL: env.WORKER_URL,
			CF_ACCOUNT_ID: env.CF_ACCOUNT_ID,
			R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
			R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
			OTEL_EXPORTER_OTLP_ENDPOINT: env.OTEL_EXPORTER_OTLP_ENDPOINT,
			OTEL_EXPORTER_OTLP_HEADERS_AUTH: env.OTEL_EXPORTER_OTLP_HEADERS_AUTH,
			BROWSERBASE_API_KEY: env.BROWSERBASE_API_KEY,
			BROWSERBASE_PROJECT_ID: env.BROWSERBASE_PROJECT_ID,
		};

		const container = await createOpenClawContainer(containerEnv, {
			sessionId,
			googleReadOnlyToken: googleToken.accessToken,
			gitAccessTier: "read",
		});

		// Track active container for Control UI proxy (non-fatal)
		try {
			await env.KV.put(ACTIVE_CONTAINER_KV_KEY, container.id, {
				expirationTtl: CONTAINER_TTL_SECONDS,
			});
		} catch (kvErr) {
			console.error(
				`[scheduled] KV container tracking failed: ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
			);
		}

		// Set KV dedup key with 4h TTL
		await env.KV.put(dedupKey, "1", { expirationTtl: 14400 });
	} catch (err) {
		const safeMessage = filterCredentials(err instanceof Error ? err.message : String(err));
		console.error(`[scheduled] handleQuickScan failed (non-fatal): ${safeMessage}`);
		try {
			const auditLogger = new AuditLogger(env.DB);
			await auditLogger.logBestEffort({
				request_id: crypto.randomUUID(),
				action: "quick_scan_failed",
				actor: "worker",
				details: JSON.stringify({ error: safeMessage }),
			});
		} catch {
			/* audit itself failed — already logged to console */
		}
	}
}

/** Hourly cron handler: dispatch due scheduled tasks. */
export async function handleScheduledTasks(env: Env, _ctx: ExecutionContext): Promise<void> {
	// Reconcile pending recurring tasks whose confirmations have been resolved
	try {
		await reconcilePendingTasks(env.DB);
	} catch (reconcileErr) {
		console.error(
			`[scheduled] reconcilePendingTasks failed (non-fatal): ${reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)}`,
		);
	}

	// Proactive alerts — stale board tasks + overdue scheduled tasks
	try {
		await checkProactiveAlerts(env);
	} catch (alertErr) {
		console.error(
			`[scheduled] checkProactiveAlerts failed (non-fatal): ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`,
		);
	}

	const dueTasks = await queryDueTasks(env.DB);

	// Quick scan — fire-and-forget container at key hours (runs regardless of due tasks)
	try {
		await handleQuickScan(env, _ctx);
	} catch (scanErr) {
		console.error(
			`[scheduled] handleQuickScan failed (non-fatal): ${scanErr instanceof Error ? scanErr.message : String(scanErr)}`,
		);
	}

	if (dueTasks.length === 0) return;

	const auditLogger = new AuditLogger(env.DB);

	for (const task of dueTasks) {
		try {
			await auditLogger.logBestEffort({
				request_id: crypto.randomUUID(),
				action: "scheduled_task_dispatch",
				actor: "worker",
				details: JSON.stringify({ taskId: task.id, summary: task.summary }),
			});

			const nextId = await executeScheduledTask(task, env.DB, async (params) => {
				// Stage prompt to R2 and spawn container (reuses briefing pipeline pattern)
				const promptContent = task.skill
					? ((await loadSkillContext(task.skill, env.KV, env.R2_SKILLS)).prompt ?? params.summary)
					: params.summary;

				const sessionId = params.sessionId;
				let situationalBlock = "";
				try {
					situationalBlock = await buildContextEnrichment(env.DB);
				} catch (enrichErr) {
					console.warn(
						`[scheduled] Context enrichment failed (non-fatal): ${enrichErr instanceof Error ? enrichErr.message : String(enrichErr)}`,
					);
				}
				const situationalSection = situationalBlock ? `\n\n${situationalBlock}` : "";
				const markedPrompt = `## Session type\nscheduled-task (Worker-triggered — execute the task below)${situationalSection}\n\n${promptContent}`;
				await env.R2_SESSIONS.put(`sessions/${sessionId}/current/prompt.md`, markedPrompt);

				// Snapshot behavioral workspace files before session (rollback target for workspace validation)
				await snapshotBehavioralFiles(env.R2_WORKSPACE, sessionId);

				// Write metadata for delegation callback
				await env.R2_SESSIONS.put(
					`sessions/${sessionId}/current/metadata.json`,
					JSON.stringify({
						chatId: env.TELEGRAM_CHAT_ID,
						requestId: crypto.randomUUID(),
						source: "scheduled",
						sessionType: "scheduled-task",
						createdAt: new Date().toISOString(),
					}),
				);

				const googleToken = await refreshReadOnlyToken({
					clientId: env.GOOGLE_CLIENT_ID,
					clientSecret: env.GOOGLE_CLIENT_SECRET,
					refreshToken: env.GOOGLE_REFRESH_TOKEN_READONLY,
				});

				const containerEnv: OpenClawContainerEnv = {
					CONTAINERS: env.CONTAINERS,
					R2_SKILLS: env.R2_SKILLS,
					R2_SESSIONS: env.R2_SESSIONS,
					SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
					WORKER_URL: env.WORKER_URL,
					CF_ACCOUNT_ID: env.CF_ACCOUNT_ID,
					R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
					R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
					OTEL_EXPORTER_OTLP_ENDPOINT: env.OTEL_EXPORTER_OTLP_ENDPOINT,
					OTEL_EXPORTER_OTLP_HEADERS_AUTH: env.OTEL_EXPORTER_OTLP_HEADERS_AUTH,
					BROWSERBASE_API_KEY: env.BROWSERBASE_API_KEY,
					BROWSERBASE_PROJECT_ID: env.BROWSERBASE_PROJECT_ID,
				};

				const container = await createOpenClawContainer(containerEnv, {
					sessionId,
					googleReadOnlyToken: googleToken.accessToken,
					gitAccessTier: "read",
				});

				// Track active container for Control UI proxy (non-fatal)
				try {
					await env.KV.put(ACTIVE_CONTAINER_KV_KEY, container.id, {
						expirationTtl: CONTAINER_TTL_SECONDS,
					});
				} catch (kvErr) {
					console.error(
						`[scheduled] KV container tracking failed: ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
					);
				}
			});

			// Send Telegram re-approval for recurring task's next instance (Invariant #3)
			if (nextId && task.recurrence && task.recurrence !== "once") {
				try {
					const nextTrigger = nextTriggerAt(task.trigger_at, task.recurrence);
					await sendRecurringConfirmation(
						env as unknown as Record<string, unknown>,
						env.DB,
						nextId,
						task.summary,
						nextTrigger,
						task.recurrence,
					);
				} catch (confErr) {
					console.error(
						`[scheduled] Failed to send recurring confirmation for next task ${nextId}: ${confErr instanceof Error ? confErr.message : String(confErr)}`,
					);
					// Non-fatal: task stays as 'pending', user can manually approve next cron run
				}
			}
		} catch (err) {
			console.error(`Scheduled task ${task.id} failed:`, err);
			await auditLogger.logBestEffort({
				request_id: crypto.randomUUID(),
				action: "scheduled_task_error",
				actor: "worker",
				details: JSON.stringify({
					taskId: task.id,
					error: err instanceof Error ? err.message : "unknown",
				}),
			});
		}
	}
}

// ---------------------------------------------------------------------------
// Public handler — daily briefing pipeline
// ---------------------------------------------------------------------------

export async function handleScheduled(env: Env, ctx: ExecutionContext): Promise<void> {
	const requestId = crypto.randomUUID();
	const logger = new AuditLogger(env.DB);

	try {
		await logger.log({
			request_id: requestId,
			action: "scheduled_briefing",
			actor: "cron",
			details: JSON.stringify({ trigger: "30 11 * * *" }),
		});
	} catch (auditErr) {
		console.error(
			`[scheduled] SECURITY: initial audit failed — aborting scheduled briefing: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
		);
		// Best-effort notification to operator
		try {
			await sendTelegramMessage.handler(
				{
					text: "⚠️ Scheduled briefing skipped — audit service unavailable.",
					parseMode: "Markdown",
				},
				env,
			);
		} catch {
			/* best-effort */
		}
		return; // Do NOT proceed without audit trail
	}

	// Memory indexing — index R2 markdown files into D1 (best-effort, non-blocking for briefing)
	try {
		const indexResult = await indexR2Files(
			env.DB,
			env.R2_WORKSPACE,
			"workspace/memory/",
			"openclaw",
			(env as Record<string, unknown>).AI as AiBinding | undefined,
			(env as Record<string, unknown>).VECTORIZE as VectorizeBinding | undefined,
		);
		await logger.logBestEffort({
			request_id: requestId,
			action: "memory_index_complete",
			actor: "cron",
			details: JSON.stringify(indexResult),
		});
	} catch (indexErr) {
		console.error(
			`[scheduled] Memory indexing failed (non-fatal): ${indexErr instanceof Error ? indexErr.message : String(indexErr)}`,
		);
	}

	// MEMORY.md hot cache — update workspace/MEMORY.md with recent diary entries (best-effort)
	try {
		const hotCacheResult = await updateMemoryHotCache(env);
		await logger.logBestEffort({
			request_id: requestId,
			action: "memory_hot_cache_update",
			actor: "cron",
			details: JSON.stringify(hotCacheResult),
		});
	} catch (hotCacheErr) {
		console.error(
			`[scheduled] MEMORY.md hot cache update failed (non-fatal): ${hotCacheErr instanceof Error ? hotCacheErr.message : String(hotCacheErr)}`,
		);
	}

	let container: Awaited<ReturnType<typeof createOpenClawContainer>> | undefined;

	try {
		// 1. Load skill context (metadata + prompt + tools)
		const skill = await loadSkillContext("comprehensive-update", env.KV, env.R2_SKILLS);

		// 2. Refresh short-lived Google read-only token for container
		const googleToken = await refreshReadOnlyToken({
			clientId: env.GOOGLE_CLIENT_ID,
			clientSecret: env.GOOGLE_CLIENT_SECRET,
			refreshToken: env.GOOGLE_REFRESH_TOKEN_READONLY,
		});

		// 3. Write skill prompt to R2 so OpenClaw finds it at startup
		const sessionId = `briefing-${new Date().toISOString().slice(0, 10)}-${requestId.slice(0, 8)}`;
		const promptKey = `sessions/${sessionId}/current/prompt.md`;
		const markedPrompt = `## Session type\nbriefing (cron-triggered — run the full HEARTBEAT.md pipeline)\n\n${skill.prompt}`;
		await env.R2_SESSIONS.put(promptKey, markedPrompt);

		// 3b. Snapshot behavioral workspace files before session (rollback target for workspace validation)
		await snapshotBehavioralFiles(env.R2_WORKSPACE, sessionId);

		// 4. Spawn container — OpenClaw starts, finds prompt, runs autonomously
		const containerEnv: OpenClawContainerEnv = {
			CONTAINERS: env.CONTAINERS,
			R2_SKILLS: env.R2_SKILLS,
			R2_SESSIONS: env.R2_SESSIONS,
			SANDBOX_AUTH_TOKEN: env.SANDBOX_AUTH_TOKEN,
			WORKER_URL: env.WORKER_URL,
			CF_ACCOUNT_ID: env.CF_ACCOUNT_ID,
			R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
			R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
			OTEL_EXPORTER_OTLP_ENDPOINT: env.OTEL_EXPORTER_OTLP_ENDPOINT,
			OTEL_EXPORTER_OTLP_HEADERS_AUTH: env.OTEL_EXPORTER_OTLP_HEADERS_AUTH,
			BROWSERBASE_API_KEY: env.BROWSERBASE_API_KEY,
			BROWSERBASE_PROJECT_ID: env.BROWSERBASE_PROJECT_ID,
		};

		container = await createOpenClawContainer(containerEnv, {
			sessionId,
			googleReadOnlyToken: googleToken.accessToken,
		});

		// Track active container for Control UI proxy (non-fatal)
		try {
			await env.KV.put(ACTIVE_CONTAINER_KV_KEY, container.id, {
				expirationTtl: CONTAINER_TTL_SECONDS,
			});
		} catch (kvErr) {
			console.error(
				`[scheduled] KV container tracking failed: ${kvErr instanceof Error ? kvErr.message : String(kvErr)}`,
			);
		}

		// 5. Poll R2 for response (OpenClaw writes to response.md when done)
		const responseKey = `sessions/${sessionId}/current/response.md`;
		const rawResponse = await pollForResponse(
			env.R2_SESSIONS,
			responseKey,
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);

		// 6. Send briefing via Telegram
		if (rawResponse === null) {
			await sendTelegramMessage.handler(
				{
					text: "Briefing timed out — OpenClaw did not produce a response within 5 minutes.",
					parseMode: "Markdown",
				},
				env,
			);
		} else {
			// Pre-filter full response (Invariants #1, #10) before chunking — catches
			// credential/PII patterns that might span a 4096-char chunk boundary.
			// splitAndSend also filters per-chunk as defense-in-depth.
			const safeResponse = scrubPii(filterCredentials(rawResponse));
			await splitAndSend({ text: safeResponse }, env);
		}

		try {
			await logger.log({
				request_id: requestId,
				action: "scheduled_briefing_complete",
				actor: "cron",
				details: JSON.stringify({
					sessionId,
					timedOut: rawResponse === null,
					outputLength: rawResponse?.length ?? 0,
				}),
			});
		} catch (auditErr) {
			console.error(
				`[scheduled] Failed to write completion audit log: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
			);
		}

		// 7. Clean up container
		ctx.waitUntil(
			container.destroy().catch((err) => {
				console.error(
					`[scheduled] Failed to destroy container in waitUntil: ${err instanceof Error ? err.message : String(err)}`,
				);
			}),
		);
	} catch (error) {
		// Clean up container on failure
		if (container) {
			try {
				await container.destroy();
			} catch {
				console.error("[scheduled] Failed to destroy container after error");
			}
		}

		const rawMessage = error instanceof Error ? error.message : "Unknown error";
		const safeMessage = scrubPii(filterCredentials(rawMessage));

		try {
			await logger.log({
				request_id: requestId,
				action: "scheduled_briefing_error",
				actor: "cron",
				details: JSON.stringify({ error: safeMessage }),
			});
		} catch (auditErr) {
			console.error(
				`[scheduled] Failed to write error audit log: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`,
			);
		}

		// Notify operator of failure without leaking credentials
		try {
			await sendTelegramMessage.handler(
				{ text: `Scheduled briefing failed: ${safeMessage}`, parseMode: "Markdown" },
				env,
			);
		} catch (telegramErr) {
			const detail = telegramErr instanceof Error ? telegramErr.message : String(telegramErr);
			console.error(
				`[scheduled] CRITICAL: Failed to send error notification to Telegram: ${filterCredentials(detail)}`,
			);
		}
	}
}
