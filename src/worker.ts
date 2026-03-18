import { Hono } from "hono";
import type { Env } from "./types";
import { requestIdMiddleware } from "./middleware/request-id";
import { jwtValidationMiddleware } from "./middleware/jwt-validation";
import { auditMiddleware } from "./middleware/audit";
import { createPolicyFreezeMiddleware } from "./middleware/policy-freeze";

const app = new Hono<{ Bindings: Env }>();

// Global middleware
app.use("*", requestIdMiddleware);

// API middleware stack
app.use("/api/*", jwtValidationMiddleware);
app.use("/api/*", auditMiddleware);
const { middleware: policyFreezeMiddleware } = createPolicyFreezeMiddleware();
app.use("/api/*", policyFreezeMiddleware);

// Routes (health endpoint — replaced in Task 8)
app.get("/api/health", (c) => {
	return c.json({ status: "ok" });
});

export default {
	fetch: app.fetch,
	scheduled: async (
		_event: ScheduledEvent,
		_env: Env,
		_ctx: ExecutionContext,
	) => {
		// Scheduled tasks -- implemented in Wave 3
	},
};
