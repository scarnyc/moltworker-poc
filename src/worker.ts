import { Hono } from "hono";

type Env = {
	DB: D1Database;
	KV: KVNamespace;
	R2: R2Bucket;
	ENVIRONMENT: string;
};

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
