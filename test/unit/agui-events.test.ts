import { describe, expect, it } from "vitest";
import { formatSseEvent } from "../../src/agui/event-types";
import type { AguiEvent } from "../../src/agui/event-types";

describe("AG-UI Event Types", () => {
	it("formats SSE event correctly", () => {
		const event: AguiEvent = {
			type: "RUN_STARTED",
			timestamp: "2026-03-17T12:00:00Z",
			runId: "run-123",
			threadId: "thread-456",
		};
		const formatted = formatSseEvent(event);
		expect(formatted).toMatch(/^data: /);
		expect(formatted).toMatch(/\n\n$/);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.type).toBe("RUN_STARTED");
		expect(parsed.runId).toBe("run-123");
	});

	it("formats TOOL_CALL_START event with args", () => {
		const event: AguiEvent = {
			type: "TOOL_CALL_START",
			timestamp: "2026-03-17T12:00:01Z",
			runId: "run-123",
			toolCallId: "tc-1",
			toolName: "search_jira",
			args: { jql: "project = DAO" },
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.toolName).toBe("search_jira");
		expect(parsed.args.jql).toBe("project = DAO");
	});

	it("formats TEXT_MESSAGE_CONTENT with delta", () => {
		const event: AguiEvent = {
			type: "TEXT_MESSAGE_CONTENT",
			timestamp: "2026-03-17T12:00:02Z",
			runId: "run-123",
			messageId: "msg-1",
			delta: "Here are the results",
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.delta).toBe("Here are the results");
	});

	it("formats STATE_SNAPSHOT with arbitrary snapshot data", () => {
		const event: AguiEvent = {
			type: "STATE_SNAPSHOT",
			timestamp: "2026-03-17T12:00:03Z",
			runId: "run-123",
			snapshot: { tasks: 5, pending_confirmations: 1 },
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.snapshot.tasks).toBe(5);
	});

	it("formats RUN_ERROR event", () => {
		const event: AguiEvent = {
			type: "RUN_ERROR",
			timestamp: "2026-03-17T12:00:04Z",
			runId: "run-123",
			error: "Container timed out",
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.error).toBe("Container timed out");
	});

	it("formats TOOL_CALL_END with result", () => {
		const event: AguiEvent = {
			type: "TOOL_CALL_END",
			timestamp: "2026-03-17T12:00:05Z",
			runId: "run-123",
			toolCallId: "tc-1",
			toolName: "search_jira",
			result: { issues: [] },
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.type).toBe("TOOL_CALL_END");
		expect(parsed.toolCallId).toBe("tc-1");
	});

	it("formats TEXT_MESSAGE_START with role assistant", () => {
		const event: AguiEvent = {
			type: "TEXT_MESSAGE_START",
			timestamp: "2026-03-17T12:00:06Z",
			runId: "run-123",
			messageId: "msg-1",
			role: "assistant",
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.role).toBe("assistant");
	});

	it("formats TEXT_MESSAGE_END", () => {
		const event: AguiEvent = {
			type: "TEXT_MESSAGE_END",
			timestamp: "2026-03-17T12:00:07Z",
			runId: "run-123",
			messageId: "msg-1",
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.type).toBe("TEXT_MESSAGE_END");
		expect(parsed.messageId).toBe("msg-1");
	});

	it("formats RUN_FINISHED with optional result", () => {
		const event: AguiEvent = {
			type: "RUN_FINISHED",
			timestamp: "2026-03-17T12:00:08Z",
			runId: "run-123",
			result: "Task completed successfully",
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.result).toBe("Task completed successfully");
	});

	it("formats RUN_FINISHED without result field", () => {
		const event: AguiEvent = {
			type: "RUN_FINISHED",
			timestamp: "2026-03-17T12:00:09Z",
			runId: "run-123",
		};
		const formatted = formatSseEvent(event);
		const parsed = JSON.parse(formatted.slice(6).trim());
		expect(parsed.type).toBe("RUN_FINISHED");
		expect(parsed.result).toBeUndefined();
	});

	it("SSE output always ends with double newline", () => {
		const event: AguiEvent = {
			type: "RUN_STARTED",
			timestamp: "2026-03-17T12:00:00Z",
			runId: "run-abc",
			threadId: "thread-xyz",
		};
		expect(formatSseEvent(event).endsWith("\n\n")).toBe(true);
	});

	it("SSE output is valid JSON after stripping the data: prefix", () => {
		const event: AguiEvent = {
			type: "STATE_SNAPSHOT",
			timestamp: "2026-03-17T12:00:00Z",
			runId: "run-abc",
			snapshot: { key: "value" },
		};
		const formatted = formatSseEvent(event);
		// Strip "data: " prefix and trailing \n\n
		const jsonStr = formatted.replace(/^data: /, "").trim();
		expect(() => JSON.parse(jsonStr)).not.toThrow();
	});
});
