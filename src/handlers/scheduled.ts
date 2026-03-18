/**
 * Scheduled Briefing Pipeline — Wave 3, Task 1
 *
 * CF Cron trigger -> refresh Google read-only token -> spawn Productivity
 * Container with comprehensive-update skill -> poll R2 for result ->
 * send briefing to Telegram.
 *
 * Security Invariants maintained:
 *   #1 — filterCredentials() strips any cred patterns before Telegram send
 *   #2 — every stage audited in D1 via AuditLogger
 *   #9 — rate limiting delegated to AI Gateway; one concurrent session
 */

import type { ContainerEnv } from "../container/productivity-container";
import { createProductivityContainer } from "../container/productivity-container";
import { filterCredentials } from "../security/credential-filter";
import { AuditLogger } from "../services/audit-logger";
import { refreshReadOnlyToken } from "../services/google-oauth";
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

	try {
		// 1. Refresh Google read-only token (short-lived, safe for container injection)
		const { accessToken: googleToken } = await refreshReadOnlyToken({
			clientId: env.GOOGLE_CLIENT_ID,
			clientSecret: env.GOOGLE_CLIENT_SECRET,
			refreshToken: env.GOOGLE_REFRESH_TOKEN_READONLY,
		});

		// 2. Load comprehensive-update skill prompt from R2
		const skillObj = await env.R2_SKILLS.get("skills/comprehensive-update/SKILL.md");
		if (!skillObj) {
			throw new Error("comprehensive-update skill not found in R2_SKILLS");
		}
		const skillPrompt = await skillObj.text();

		// 3. Derive worker base URL (used for OPENAI_BASE_URL / MCP_SERVER_URL)
		const workerBaseUrl = env.WORKER_URL || "http://localhost:8787";

		// 4. Spawn Productivity Container with secure env (no long-lived secrets)
		const sessionId = `briefing-${new Date().toISOString().slice(0, 10)}`;
		const sandboxToken = env.SANDBOX_AUTH_TOKEN;

		const containerEnv: ContainerEnv = {
			CONTAINERS: env.CONTAINERS,
			R2_SKILLS: env.R2_SKILLS,
			R2_SESSIONS: env.R2_SESSIONS,
			SANDBOX_AUTH_TOKEN: sandboxToken,
			OPENAI_API_KEY: env.OPENAI_API_KEY,
			AI_GATEWAY_URL: env.AI_GATEWAY_URL,
			TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
			TELEGRAM_CHAT_ID: env.TELEGRAM_CHAT_ID,
			ENVIRONMENT: env.ENVIRONMENT,
		};

		// createProductivityContainer builds OPENAI_BASE_URL and MCP_SERVER_URL
		// internally from ENVIRONMENT; we pass googleToken + sessionId.
		const container = await createProductivityContainer(containerEnv, {
			sessionId,
			googleReadOnlyToken: googleToken,
		});

		// 5. Inject skill prompt into the container via exec (array form — no shell injection)
		//    Container receives the prompt via env var and runs the openclaw skill.
		await container.exec([
			"env",
			`SKILL_PROMPT=${skillPrompt}`,
			`SANDBOX_AUTH_TOKEN=${sandboxToken}`,
			`OPENAI_BASE_URL=${workerBaseUrl}/api/sandbox/llm`,
			`MCP_SERVER_URL=${workerBaseUrl}/api/mcp`,
			"openclaw",
			"run",
		]);

		// 6. Poll R2 for briefing result; notify Telegram when ready
		ctx.waitUntil(pollForResult(env, logger, sessionId, requestId));
	} catch (error) {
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
		} catch {
			console.error("[scheduled] CRITICAL: Failed to send error notification to Telegram");
		}
	}
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function pollForResult(
	env: Env,
	logger: AuditLogger,
	sessionId: string,
	requestId: string,
): Promise<void> {
	const maxWaitMs = 5 * 60 * 1000; // 5 minutes
	const pollIntervalMs = 5_000; // 5 seconds
	const start = Date.now();

	try {
		while (Date.now() - start < maxWaitMs) {
			const result = await env.R2_SESSIONS.get(`sessions/${sessionId}/response.md`);
			if (result) {
				const rawBriefing = await result.text();
				const briefing = filterCredentials(rawBriefing); // Invariant #1

				await sendTelegramMessage.handler({ text: briefing, parseMode: "Markdown" }, env);

				await logger.log({
					request_id: requestId,
					action: "scheduled_briefing_complete",
					actor: "cron",
					details: JSON.stringify({ sessionId, length: briefing.length }),
				});
				return;
			}
			await new Promise((r) => setTimeout(r, pollIntervalMs));
		}

		await sendTelegramMessage.handler(
			{
				text: "Scheduled briefing timed out after 5 minutes.",
				parseMode: "Markdown",
			},
			env,
		);

		await logger.log({
			request_id: requestId,
			action: "scheduled_briefing_timeout",
			actor: "cron",
			details: JSON.stringify({ sessionId, waitedMs: Date.now() - start }),
		});
	} catch (error) {
		const rawMessage = error instanceof Error ? error.message : "Unknown poll error";
		const safeMessage = filterCredentials(rawMessage);
		await logger.log({
			request_id: requestId,
			action: "scheduled_briefing_poll_error",
			actor: "cron",
			details: JSON.stringify({ sessionId, error: safeMessage }),
		});
		try {
			await sendTelegramMessage.handler(
				{ text: `Scheduled briefing poll failed: ${safeMessage}`, parseMode: "Markdown" },
				env,
			);
		} catch {
			console.error("[scheduled] CRITICAL: Failed to send poll error notification to Telegram");
		}
	}
}
