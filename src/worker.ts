import { Hono } from "hono";

import type { Env } from "./types";

const app = new Hono<{ Bindings: Env }>();

app.get("/api/health", (c) => {
	return c.json({ status: "ok" });
});

export default {
	fetch: app.fetch,
	scheduled: async (_event: ScheduledEvent, _env: Env, _ctx: ExecutionContext) => {
		// Scheduled tasks -- implemented in Wave 3
	},
};
