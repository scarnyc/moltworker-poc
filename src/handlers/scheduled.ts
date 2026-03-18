/**
 * Scheduled Briefing Pipeline — Wave 3, Task 1
 *
 * CF Cron trigger -> refresh Google read-only token -> spawn OpenClaw
 * Container with comprehensive-update skill -> poll R2 for result ->
 * send briefing to Telegram.
 *
 * Security Invariants maintained:
 *   #1 — filterCredentials() strips any cred patterns before Telegram send
 *   #2 — every stage audited in D1 via AuditLogger
 *   #9 — rate limiting delegated to AI Gateway; one concurrent session
 */

import type { OpenClawContainerEnv } from "../container/openclaw-container";
import { createOpenClawContainer } from "../container/openclaw-container";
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

	let container: Awaited<ReturnType<typeof createOpenClawContainer>> | undefined;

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

		// 3. Spawn OpenClaw Container with secure env (no long-lived secrets)
		const sessionId = `briefing-${new Date().toISOString().slice(0, 10)}`;
		const sandboxToken = env.SANDBOX_AUTH_TOKEN;

		const containerEnv: OpenClawContainerEnv = {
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

		// createOpenClawContainer builds OPENAI_BASE_URL and MCP_SERVER_URL
		// internally; we pass googleToken + sessionId.
		container = await createOpenClawContainer(containerEnv, {
			sessionId,
			googleReadOnlyToken: googleToken,
		});

		// 4. Write skill prompt to R2 session path, then invoke OpenClaw via container.exec.
		//    The entrypoint.sh detects /root/.sessions/current/prompt.md and runs
		//    OpenClaw in non-interactive mode with --print flag.
		//    Note: container.exec uses array form (no shell) — safe from injection.
		await env.R2_SESSIONS.put("current/prompt.md", skillPrompt);

		const execResult = await container.exec([
			"openclaw",
			"--print",
			"--prompt-file",
			"/root/.sessions/current/prompt.md",
		]);

		if (execResult.exitCode !== 0) {
			const stderr = filterCredentials(execResult.stderr || execResult.stdout);
			throw new Error(`OpenClaw exec failed (exit ${execResult.exitCode}): ${stderr}`);
		}

		// 5. Poll R2 for briefing result; notify Telegram when ready
		ctx.waitUntil(pollForResult(env, logger, sessionId, requestId));
	} catch (error) {
		// Clean up container on failure to prevent resource leaks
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
			const result = await env.R2_SESSIONS.get("current/response.md");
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
		} catch (telegramErr) {
			const detail = telegramErr instanceof Error ? telegramErr.message : String(telegramErr);
			console.error(
				`[scheduled] CRITICAL: Failed to send poll error notification to Telegram: ${filterCredentials(detail)}`,
			);
		}
	}
}
