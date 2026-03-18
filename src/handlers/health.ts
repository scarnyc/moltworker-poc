import type { Context } from "hono";
import type { Env } from "../types";

const WORKER_VERSION = "0.1.0";
const startedAt = Date.now();

export async function healthHandler(c: Context<{ Bindings: Env }>) {
	const uptimeMs = Date.now() - startedAt;
	return c.json({
		status: "ok",
		version: WORKER_VERSION,
		environment: c.env.ENVIRONMENT,
		uptime_seconds: Math.floor(uptimeMs / 1000),
		timestamp: new Date().toISOString(),
	});
}
