/**
 * Scheduled Briefing Pipeline — Equip Architecture
 *
 * CF Cron trigger -> load skill -> spawn offline container ->
 * run Worker-driven agent loop -> send briefing to Telegram.
 *
 * Security Invariants maintained:
 *   #1 — filterCredentials() strips cred patterns (via agent loop + final send)
 *   #2 — every stage audited in D1 via AuditLogger
 *   #9 — rate limiting delegated to AI Gateway; one concurrent session
 *   #11 — agent loop has max iterations guard
 */

import { runAgentLoop } from "../agent/loop";
import type { OpenClawContainerEnv } from "../container/openclaw-container";
import { createOpenClawContainer } from "../container/openclaw-container";
import { filterCredentials } from "../security/credential-filter";
import { AuditLogger } from "../services/audit-logger";
import { loadSkillContext } from "../skills/loader";
import { sendTelegramMessage } from "../tools/telegram";
import type { Env } from "../types";

// ---------------------------------------------------------------------------
// Public handler
// ---------------------------------------------------------------------------

export async function handleScheduled(env: Env, ctx: ExecutionContext): Promise<void> {
	const requestId = crypto.randomUUID();
	const logger = new AuditLogger(env.DB);

	await logger.log({
		request_id: requestId,
		action: "scheduled_briefing",
		actor: "cron",
		details: JSON.stringify({ trigger: "30 11 * * *" }),
	});

	let container: Awaited<ReturnType<typeof createOpenClawContainer>> | undefined;

	try {
		// 1. Load skill context (metadata + prompt + tools)
		const skill = await loadSkillContext("comprehensive-update", env.KV, env.R2_SKILLS);

		// 2. Spawn offline container (no credentials, no internet)
		const sessionId = `briefing-${new Date().toISOString().slice(0, 10)}-${requestId.slice(0, 8)}`;

		const containerEnv: OpenClawContainerEnv = {
			CONTAINERS: env.CONTAINERS,
			R2_SKILLS: env.R2_SKILLS,
			R2_SESSIONS: env.R2_SESSIONS,
		};

		container = await createOpenClawContainer(containerEnv, { sessionId });

		// 3. Run Worker-driven agent loop
		const result = await runAgentLoop(env, skill, container, sessionId);

		// 4. Send briefing via Telegram
		const briefing = filterCredentials(result.output);

		if (result.status === "error") {
			// Defense-in-depth: re-filter error at Telegram boundary (Invariant #1)
			const safeError = filterCredentials(result.error ?? "unknown error");
			await sendTelegramMessage.handler(
				{ text: `Briefing failed: ${safeError}`, parseMode: "Markdown" },
				env,
			);
		} else {
			const statusNote =
				result.status === "max_iterations"
					? "\n\n_(briefing may be incomplete — hit iteration limit)_"
					: "";
			await sendTelegramMessage.handler(
				{ text: `${briefing}${statusNote}`, parseMode: "Markdown" },
				env,
			);
		}

		await logger.log({
			request_id: requestId,
			action: "scheduled_briefing_complete",
			actor: "cron",
			details: JSON.stringify({
				sessionId,
				status: result.status,
				iterations: result.iterations,
				outputLength: briefing.length,
			}),
		});

		// 5. Clean up container
		ctx.waitUntil(container.destroy().catch(() => {}));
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
		const safeMessage = filterCredentials(rawMessage);

		await logger.log({
			request_id: requestId,
			action: "scheduled_briefing_error",
			actor: "cron",
			details: JSON.stringify({ error: safeMessage }),
		});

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
