import type { ResolveConfigFn } from "@microlabs/otel-cf-workers";
import { instrument } from "@microlabs/otel-cf-workers";
import { Hono } from "hono";
import { AuthenticationError, EgressError, PolicyViolationError } from "./errors";
import type { Env } from "./types";

// Re-export Container DO classes — Wrangler requires them from the entrypoint
export { OpenClawContainer } from "./container/openclaw-do";
export { SessionDO } from "./session/session-do";

import { renderBoardHtml } from "./board/board-html";
import { handleAguiEvents } from "./handlers/agui-events";
import { adminAuth, handleAuditExport } from "./handlers/audit-export";
import {
	createTask,
	deleteTask,
	listTasks,
	moveTask,
	seedTasks,
	updateTask,
} from "./handlers/board-api";
import { handleChannelLink } from "./handlers/channel-link";
import { handleControlProxy, handleControlRestart } from "./handlers/control-proxy";
import { handleDelegationCallback } from "./handlers/delegation-callback";
import { handleGoogleAuth } from "./handlers/google-auth";
import { healthHandler } from "./handlers/health";
import { handleLlmProxy } from "./handlers/llm-proxy";
import { handleMcpRequest } from "./handlers/mcp-server";
import { handleMemoryObserve, handleMemorySearch } from "./handlers/memory-api";
import {
	handleOpenclawApprovalCheck,
	handleOpenclawApprovalConsume,
	handleOpenclawApprovalRequest,
} from "./handlers/openclaw-approval";
import { handleSandboxAudit } from "./handlers/sandbox-audit";
import { handleTelegramWebhook } from "./handlers/telegram-webhook";
import {
	handleWebcrawlApprovalCheck,
	handleWebcrawlApprovalConsume,
	handleWebcrawlApprovalRequest,
} from "./handlers/webcrawl-approval";
import { bodyLimit } from "hono/body-limit";
import { auditMiddleware } from "./middleware/audit";
import { boardAuth } from "./middleware/board-auth";
import { jwtValidationMiddleware } from "./middleware/jwt-validation";
import { createPolicyFreezeMiddleware } from "./middleware/policy-freeze";
import { requestIdMiddleware } from "./middleware/request-id";
import { securityHeaders } from "./middleware/security-headers";
import { sandboxAuth } from "./security/sandbox-auth";
import { registerAllTools } from "./tools/register-all";

// Register all MCP tools before route handling
registerAllTools();

const app = new Hono<{ Bindings: Env }>();

// Global error handler
app.onError((err, c) => {
	const requestId = c.get("requestId") ?? "unknown";
	console.error(`[${requestId}] ${err.constructor.name}: ${err.message}`);

	if (err instanceof AuthenticationError) {
		return c.json({ error: "Authentication failed", request_id: requestId }, 401);
	}
	if (err instanceof EgressError || err instanceof PolicyViolationError) {
		return c.json({ error: err.message, request_id: requestId }, 403);
	}

	return c.json({ error: "Internal server error", request_id: requestId }, 500);
});

// Global middleware
app.use("*", requestIdMiddleware);

// Policy freeze — must run before any route that reads c.get("policy") (Invariant #6)
const { middleware: policyFreezeMiddleware } = createPolicyFreezeMiddleware();
app.use("*", policyFreezeMiddleware);

// Request body size limit — defense-in-depth against oversized payloads.
// LLM proxy exempt: 200K-token conversations can exceed 1MB with tool results + system prompts.
app.use("/api/mcp", bodyLimit({ maxSize: 1024 * 1024 }));
app.use("/api/telegram/*", bodyLimit({ maxSize: 1024 * 1024 }));
app.use("/board/*", bodyLimit({ maxSize: 1024 * 1024 }));
app.use("/api/sandbox/llm", bodyLimit({ maxSize: 10 * 1024 * 1024 })); // 10MB for LLM proxy
app.use("/api/sandbox/llm/*", bodyLimit({ maxSize: 10 * 1024 * 1024 }));
app.use("/api/sandbox/delegation-callback", bodyLimit({ maxSize: 2 * 1024 * 1024 })); // 2MB for callbacks
app.use("/api/admin/*", bodyLimit({ maxSize: 1024 * 1024 }));

// Health check — public (returns only {"status":"ok"}, no sensitive data)
app.get("/api/health", healthHandler);

// Telegram webhook (no sandbox auth — Telegram calls this directly)
app.post("/api/telegram/webhook", handleTelegramWebhook);

// AG-UI SSE event stream (sandbox auth — called by frontend/container)
app.post("/api/agui/events", sandboxAuth(), handleAguiEvents);

// Container-facing routes (Sandbox auth)
app.use("/api/mcp", sandboxAuth());
app.use("/api/sandbox/*", sandboxAuth());

app.post("/api/mcp", auditMiddleware, handleMcpRequest);
app.post("/api/sandbox/llm", handleLlmProxy);
app.post("/api/sandbox/llm/*", handleLlmProxy);
app.post("/api/sandbox/google-auth", handleGoogleAuth);
app.post("/api/sandbox/delegation-callback", (c) => handleDelegationCallback(c));
app.post("/api/sandbox/audit", (c) => handleSandboxAudit(c));
app.post("/api/sandbox/openclaw/request-approval", (c) => handleOpenclawApprovalRequest(c));
app.get("/api/sandbox/openclaw/check-approval", (c) => handleOpenclawApprovalCheck(c));
app.post("/api/sandbox/openclaw/consume-approval", handleOpenclawApprovalConsume);

// Web crawl approval (container_web_crawl HITL — MOL-11)
app.post("/api/sandbox/webcrawl/request-approval", (c) => handleWebcrawlApprovalRequest(c));
app.get("/api/sandbox/webcrawl/check-approval", (c) => handleWebcrawlApprovalCheck(c));
app.post("/api/sandbox/webcrawl/consume-approval", (c) => handleWebcrawlApprovalConsume(c));

// Admin routes (JWT + API key auth)
app.use("/api/admin/*", jwtValidationMiddleware);
app.get("/api/admin/audit/export", auditMiddleware, adminAuth(), handleAuditExport);
app.post("/api/admin/memory/observe", adminAuth(), handleMemoryObserve);
app.get("/api/admin/memory/search", adminAuth(), handleMemorySearch);

// Security headers — browser-facing routes only (CSP, X-Frame-Options, etc.)
app.use("/board", securityHeaders());
app.use("/board/*", securityHeaders());
app.use("/control/*", securityHeaders());

// Board routes — Kanban UI + REST API (bearer token auth via BOARD_AUTH_TOKEN)
app.get("/board", boardAuth(), (c) => c.html(renderBoardHtml()));
app.get("/board/api/tasks", boardAuth(), (c) => listTasks(c));
app.post("/board/api/tasks", boardAuth(), (c) => createTask(c));
app.put("/board/api/tasks/:id", boardAuth(), (c) => updateTask(c));
app.patch("/board/api/tasks/:id/move", boardAuth(), (c) => moveTask(c));
app.delete("/board/api/tasks/:id", boardAuth(), (c) => deleteTask(c));
app.post("/board/api/tasks/seed", boardAuth(), (c) => seedTasks(c));

// Control UI — proxy to OpenClaw gateway inside container (CF Access + cookie auth)
const controlAuth = boardAuth({ cookieName: "control_session", cookiePath: "/control" });
app.all("/control/restart", jwtValidationMiddleware, controlAuth, (c) => handleControlRestart(c));
app.get("/control", jwtValidationMiddleware, controlAuth, (c) => handleControlProxy(c));
app.all("/control/*", jwtValidationMiddleware, controlAuth, (c) => handleControlProxy(c));

// Channel identity linking — CF Access one-time auth for Telegram/future channels
app.get("/auth/channel-link", jwtValidationMiddleware, (c) => handleChannelLink(c));

// OTel instrumentation — wraps all exported handlers (fetch, scheduled).
// Traces silently discarded when OTEL_EXPORTER_OTLP_ENDPOINT is not set.
const otelConfig: ResolveConfigFn = (env: Record<string, unknown>, _trigger) => {
	const endpoint = (env.OTEL_EXPORTER_OTLP_ENDPOINT as string) || "";
	const token = (env.OTEL_EXPORTER_OTLP_HEADERS_AUTH as string) || "";
	if (!endpoint) {
		// No endpoint — use a sampling rate of 0 to prevent span creation entirely
		return {
			exporter: { url: "https://localhost/__noop__", headers: {} as Record<string, string> },
			service: { name: "moltworker-worker" },
			sampling: { headSampler: { acceptRemote: false, ratio: 0 } },
		};
	}
	if (!token) {
		console.error(
			"[otel] OTEL_EXPORTER_OTLP_ENDPOINT is set but OTEL_EXPORTER_OTLP_HEADERS_AUTH is empty — span export will fail with 401",
		);
	}
	return {
		exporter: {
			url: `${endpoint}/v1/traces`,
			headers: {
				Authorization: `Bearer ${token}`,
				"X-Axiom-Dataset": "moltworker-traces",
			},
		},
		service: { name: "moltworker-worker" },
	};
};

const workerHandler = {
	fetch: app.fetch,
	scheduled: async (event: ScheduledController, env: Env, ctx: ExecutionContext) => {
		// Log every cron invocation to D1 before dispatching — proves cron delivery
		console.log(`[worker] Cron fired: "${event.cron}" at ${new Date().toISOString()}`);
		try {
			await env.DB.prepare(
				"INSERT INTO audit_log (request_id, action, actor, details, timestamp) VALUES (?, ?, ?, ?, datetime('now'))",
			)
				.bind(crypto.randomUUID(), "cron_dispatch", "cron", JSON.stringify({ cron: event.cron }))
				.run();
		} catch (err) {
			console.error(
				"[worker] Cron audit write failed (non-fatal):",
				err instanceof Error ? err.message : err,
			);
		}

		// Dispatch based on cron schedule:
		//   "30 11 * * *" → daily briefing pipeline
		//   "0 4 * * *"   → midnight memory consolidation (EDT)
		//   "0 */6 * * *" → 6-hourly scheduled task dispatch (proactive agency)
		if (event.cron === "0 4 * * *") {
			const { handleMemoryConsolidation } = await import("./handlers/memory-consolidation");
			const result = await handleMemoryConsolidation(env);
			if (result.error) {
				console.error(`[worker] Memory consolidation error: ${result.error}`);
				try {
					const { sendTelegramMessage } = await import("./tools/telegram");
					await sendTelegramMessage.handler(
						{ text: `Memory consolidation error: ${result.error}` },
						env,
					);
				} catch (notifyErr) {
					console.error(
						"[worker] Consolidation notification failed (non-fatal):",
						notifyErr instanceof Error ? notifyErr.message : notifyErr,
					);
				}
			}
			return;
		}
		if (event.cron === "0 */6 * * *") {
			const { handleScheduledTasks } = await import("./handlers/scheduled");
			await handleScheduledTasks(env, ctx);
			return;
		}
		// Default: daily briefing pipeline
		const { handleScheduled } = await import("./handlers/scheduled");
		await handleScheduled(env, ctx);
	},
};

export default instrument(workerHandler, otelConfig);
