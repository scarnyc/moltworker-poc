import { Hono } from "hono";
import { AuthenticationError, EgressError, PolicyViolationError } from "./errors";
import type { Env } from "./types";

import { handleAguiEvents } from "./handlers/agui-events";
import { handleGoogleAuth } from "./handlers/google-auth";
import { healthHandler } from "./handlers/health";
import { handleLlmProxy } from "./handlers/llm-proxy";
import { handleMcpRequest } from "./handlers/mcp-server";
import { handleTelegramWebhook } from "./handlers/telegram-webhook";
import { auditMiddleware } from "./middleware/audit";
import { jwtValidationMiddleware } from "./middleware/jwt-validation";
import { createPolicyFreezeMiddleware } from "./middleware/policy-freeze";
import { requestIdMiddleware } from "./middleware/request-id";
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

// Human-facing routes (Zero Trust JWT)
app.use("/api/health", jwtValidationMiddleware);
app.use("/api/health", auditMiddleware);
const { middleware: policyFreezeMiddleware } = createPolicyFreezeMiddleware();
app.use("/api/health", policyFreezeMiddleware);
app.get("/api/health", healthHandler);

// Telegram webhook (no sandbox auth — Telegram calls this directly)
app.post("/api/telegram/webhook", handleTelegramWebhook);

// AG-UI SSE event stream (sandbox auth — called by frontend/container)
app.post("/api/agui/events", sandboxAuth(), handleAguiEvents);

// Container-facing routes (Sandbox auth)
app.use("/api/mcp", sandboxAuth());
app.use("/api/sandbox/*", sandboxAuth());

app.post("/api/mcp", auditMiddleware, handleMcpRequest);
app.post("/api/sandbox/llm/*", handleLlmProxy);
app.post("/api/sandbox/google-auth", handleGoogleAuth);

export default {
	fetch: app.fetch,
	scheduled: async (_event: ScheduledEvent, env: Env, ctx: ExecutionContext) => {
		// Dynamic import avoids eagerly bundling scheduled.ts (and its telegram.ts dep)
		// into the worker entry point — required for Vitest module mocks to work correctly.
		const { handleScheduled } = await import("./handlers/scheduled");
		await handleScheduled(env, ctx);
	},
};
