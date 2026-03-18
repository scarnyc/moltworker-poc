import { Hono } from "hono";
import type { Context } from "hono";
import { healthHandler } from "./handlers/health";
import { auditMiddleware } from "./middleware/audit";
import { jwtValidationMiddleware } from "./middleware/jwt-validation";
import { createPolicyFreezeMiddleware } from "./middleware/policy-freeze";
import { requestIdMiddleware } from "./middleware/request-id";
import type { Env } from "./types";

const app = new Hono<{ Bindings: Env }>();

// Global middleware
app.use("*", requestIdMiddleware);

// API middleware stack
app.use("/api/*", jwtValidationMiddleware);
app.use("/api/*", auditMiddleware);
const { middleware: policyFreezeMiddleware } = createPolicyFreezeMiddleware();
app.use("/api/*", policyFreezeMiddleware);

// Routes
app.get("/api/health", healthHandler);

// Wave 2 route stubs -- return 501 Not Implemented
const notImplemented = (c: Context) =>
	c.json({ error: "Not Implemented -- available in Wave 2" }, 501);

app.post("/api/mcp", notImplemented);
app.post("/api/sandbox/llm", notImplemented);
app.post("/api/sandbox/google-auth", notImplemented);
app.post("/api/telegram/webhook", notImplemented);

export default {
	fetch: app.fetch,
	scheduled: async (_event: ScheduledEvent, _env: Env, _ctx: ExecutionContext) => {
		// Scheduled tasks -- implemented in Wave 3
	},
};
