/**
 * Scheduling MCP tools — proactive agency infrastructure.
 *
 * Three tools:
 *   schedule_task — create a future follow-up or recurring check (ask-tier HITL)
 *   cancel_scheduled_task — cancel a pending/approved task (allow-tier)
 *   list_scheduled_tasks — list active scheduled tasks (allow-tier)
 *
 * Security:
 *   - schedule_task is ask-tier (HITL via Telegram for every schedule)
 *   - schedule_task excluded from scheduled session tool sets (no recursion)
 *   - Active task cap: MAX_SCHEDULED_TASKS (10)
 *   - Horizon cap: SCHEDULE_HORIZON_DAYS (7)
 *   - Per-session budget: 5 (in DEFAULT_TOOL_BUDGETS)
 *   - Injection scan on summary at creation time (Invariant #13)
 */

import { z } from "zod";
import { scanForInjection } from "../security/prompt-injection";
import { MAX_SCHEDULED_TASKS, SCHEDULE_HORIZON_DAYS } from "../session/types";
import type { Env } from "../types";

export const ScheduleTaskSchema = z.object({
	summary: z.string().min(1).max(500),
	trigger_at: z.string().datetime(),
	recurrence: z.enum(["once", "daily", "weekly"]).optional(),
	skill: z.string().max(100).optional(),
	tools: z.array(z.string()).optional(),
});

export const CancelScheduledTaskSchema = z.object({
	task_id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
});

export const ListScheduledTasksSchema = z.object({}).passthrough();

export async function scheduleTask(
	args: z.infer<typeof ScheduleTaskSchema>,
	env: Pick<Env, "DB"> & { _sessionId?: string },
): Promise<{ content: string }> {
	const input = ScheduleTaskSchema.parse(args);

	// Injection scan on summary (Invariant #13 — defense in depth at creation time)
	const injectionResult = scanForInjection({ summary: input.summary });
	if (injectionResult.detected && injectionResult.confidence === "high") {
		return {
			content: JSON.stringify({
				status: "error",
				message: "Schedule summary blocked: potential injection detected.",
			}),
		};
	}

	// Recursion prevention: schedule_task must never appear in tools array
	if (input.tools?.includes("schedule_task")) {
		return {
			content: JSON.stringify({
				status: "error",
				message: "schedule_task cannot be included in the tools array (recursion prevention).",
			}),
		};
	}

	// Horizon cap: reject tasks more than N days in the future
	const triggerDate = new Date(input.trigger_at);
	const horizonMs = SCHEDULE_HORIZON_DAYS * 24 * 60 * 60 * 1000;
	if (triggerDate.getTime() - Date.now() > horizonMs) {
		return {
			content: JSON.stringify({
				status: "error",
				message: `Cannot schedule more than ${SCHEDULE_HORIZON_DAYS} days in the future.`,
			}),
		};
	}

	// Active task cap
	const countResult = await env.DB.prepare(
		"SELECT COUNT(*) as cnt FROM scheduled_tasks WHERE status IN ('pending', 'approved')",
	)
		.bind()
		.first<{ cnt: number }>();
	const activeCount = countResult?.cnt ?? 0;
	if (activeCount >= MAX_SCHEDULED_TASKS) {
		return {
			content: JSON.stringify({
				status: "error",
				message: `Active scheduled task limit reached (${MAX_SCHEDULED_TASKS}). Cancel existing tasks first.`,
			}),
		};
	}

	const id = `sched-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
	const now = new Date().toISOString();
	const sessionId = env._sessionId ?? "unknown";

	await env.DB.prepare(
		`INSERT INTO scheduled_tasks (id, summary, trigger_at, recurrence, skill, tools, status, created_by_session, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
	)
		.bind(
			id,
			input.summary,
			input.trigger_at,
			input.recurrence ?? null,
			input.skill ?? null,
			input.tools ? JSON.stringify(input.tools) : null,
			sessionId,
			now,
		)
		.run();

	return {
		content: JSON.stringify({
			status: "pending_confirmation",
			id,
			summary: input.summary,
			trigger_at: input.trigger_at,
			recurrence: input.recurrence ?? null,
		}),
	};
}

export async function cancelScheduledTask(
	args: z.infer<typeof CancelScheduledTaskSchema>,
	env: Pick<Env, "DB">,
): Promise<{ content: string }> {
	const input = CancelScheduledTaskSchema.parse(args);

	const task = await env.DB.prepare("SELECT status FROM scheduled_tasks WHERE id = ?")
		.bind(input.task_id)
		.first<{ status: string }>();

	if (!task) {
		return {
			content: JSON.stringify({
				status: "error",
				message: `Task ${input.task_id} not found.`,
			}),
		};
	}

	if (task.status === "executed" || task.status === "cancelled") {
		return {
			content: JSON.stringify({
				status: "error",
				message: `Task ${input.task_id} is already ${task.status}.`,
			}),
		};
	}

	const now = new Date().toISOString();
	await env.DB.prepare(
		"UPDATE scheduled_tasks SET status = 'cancelled', cancelled_at = ? WHERE id = ?",
	)
		.bind(now, input.task_id)
		.run();

	return {
		content: JSON.stringify({
			status: "cancelled",
			task_id: input.task_id,
		}),
	};
}

export async function listScheduledTasks(
	_args: z.infer<typeof ListScheduledTasksSchema>,
	env: Pick<Env, "DB">,
): Promise<{ content: string }> {
	const result = await env.DB.prepare(
		"SELECT id, summary, trigger_at, recurrence, status, created_at FROM scheduled_tasks WHERE status IN ('pending', 'approved') ORDER BY trigger_at ASC",
	)
		.bind()
		.all<{
			id: string;
			summary: string;
			trigger_at: string;
			recurrence: string | null;
			status: string;
			created_at: string;
		}>();

	return {
		content: JSON.stringify({ tasks: result.results }),
	};
}

export const scheduleTaskTool = {
	name: "schedule_task",
	description:
		"Schedule a future follow-up or recurring check. Creates a task that will execute at the specified time. Requires Chief's approval via Telegram.",
	inputSchema: ScheduleTaskSchema,
	requiresHitl: true as const,
	handler: scheduleTask,
};

export const cancelScheduledTaskTool = {
	name: "cancel_scheduled_task",
	description: "Cancel a pending or approved scheduled task by ID.",
	inputSchema: CancelScheduledTaskSchema,
	requiresHitl: false as const,
	handler: cancelScheduledTask,
};

export const listScheduledTasksTool = {
	name: "list_scheduled_tasks",
	description:
		"List all active scheduled tasks (pending and approved) with their trigger times and recurrence.",
	inputSchema: ListScheduledTasksSchema,
	requiresHitl: false as const,
	handler: listScheduledTasks,
};
