import { describe, expect, it } from "vitest";
import {
	DEFAULT_TOOL_BUDGETS,
	MAX_SCHEDULED_TASKS,
	SCHEDULED_SESSION_WRITE_BUDGET,
	SCHEDULED_SESSION_TOOL_CAP,
	SCHEDULE_HORIZON_DAYS,
} from "../../src/session/types";

describe("session types — scheduling constants", () => {
	it("schedule_task has a per-session budget of 5", () => {
		expect(DEFAULT_TOOL_BUDGETS.schedule_task).toBe(5);
	});

	it("MAX_SCHEDULED_TASKS caps active tasks at 10", () => {
		expect(MAX_SCHEDULED_TASKS).toBe(10);
	});

	it("scheduled sessions have reduced write budget", () => {
		expect(SCHEDULED_SESSION_WRITE_BUDGET).toBe(2);
	});

	it("scheduled sessions have total tool call cap", () => {
		expect(SCHEDULED_SESSION_TOOL_CAP).toBe(15);
	});

	it("schedule horizon is 7 days", () => {
		expect(SCHEDULE_HORIZON_DAYS).toBe(7);
	});
});
