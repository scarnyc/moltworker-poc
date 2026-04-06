/**
 * Proactive mode toggle — allows the agent to pause/resume Worker-level
 * proactive alerts (checkProactiveAlerts) and quick-scan container sessions
 * (handleQuickScan).
 *
 * KV key: "proactive-mode"
 * Values: "paused" = skip proactive behaviors | "active" (or absent) = run normally
 *
 * Security: allow-tier (no HITL) — toggling proactive mode is a low-risk
 * operational control, not a write to external systems.
 */

import { z } from "zod";
import type { Env } from "../types";

export const PROACTIVE_MODE_KV_KEY = "proactive-mode";

export const SetProactiveModeSchema = z.object({
	mode: z.enum(["active", "paused"]),
});

export async function setProactiveMode(
	args: z.infer<typeof SetProactiveModeSchema>,
	env: Pick<Env, "KV">,
): Promise<{ content: string }> {
	const input = SetProactiveModeSchema.parse(args);

	await env.KV.put(
		PROACTIVE_MODE_KV_KEY,
		input.mode,
		input.mode === "paused" ? { expirationTtl: 86400 } : undefined,
	);

	return {
		content: JSON.stringify({
			status: "ok",
			mode: input.mode,
			message:
				input.mode === "paused"
					? "Proactive alerts and quick-scan sessions are now paused. Scheduled task dispatch and reconciliation continue normally."
					: "Proactive alerts and quick-scan sessions are now active.",
		}),
	};
}

export const setProactiveModeTool = {
	name: "set_proactive_mode",
	description:
		"Pause or resume Worker-level proactive alerts and quick-scan container sessions. Does not affect scheduled task dispatch or reconciliation.",
	inputSchema: SetProactiveModeSchema,
	requiresHitl: false as const,
	handler: setProactiveMode,
};
