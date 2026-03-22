/**
 * AG-UI Protocol event type definitions.
 *
 * These types represent the event shapes streamed over SSE from the
 * POST /api/agui/events endpoint. The agent loop writes events to R2;
 * the SSE handler reads and streams them with credential filtering applied.
 *
 * Reference: AG-UI protocol (https://github.com/ag-ui-protocol/ag-ui)
 */

export type AguiEventType =
	| "RUN_STARTED"
	| "TOOL_CALL_START"
	| "TOOL_CALL_END"
	| "TEXT_MESSAGE_START"
	| "TEXT_MESSAGE_CONTENT"
	| "TEXT_MESSAGE_END"
	| "STATE_SNAPSHOT"
	| "STATE_DELTA"
	| "STEP_STARTED"
	| "STEP_FINISHED"
	| "RUN_FINISHED"
	| "RUN_ERROR";

export interface AguiBaseEvent {
	type: AguiEventType;
	timestamp: string;
	runId: string;
}

export interface RunStartedEvent extends AguiBaseEvent {
	type: "RUN_STARTED";
	threadId: string;
}

export interface ToolCallStartEvent extends AguiBaseEvent {
	type: "TOOL_CALL_START";
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
}

export interface ToolCallEndEvent extends AguiBaseEvent {
	type: "TOOL_CALL_END";
	toolCallId: string;
	toolName: string;
	result: unknown;
}

export interface TextMessageStartEvent extends AguiBaseEvent {
	type: "TEXT_MESSAGE_START";
	messageId: string;
	role: "assistant";
}

export interface TextMessageContentEvent extends AguiBaseEvent {
	type: "TEXT_MESSAGE_CONTENT";
	messageId: string;
	delta: string;
}

export interface TextMessageEndEvent extends AguiBaseEvent {
	type: "TEXT_MESSAGE_END";
	messageId: string;
}

export interface StateSnapshotEvent extends AguiBaseEvent {
	type: "STATE_SNAPSHOT";
	snapshot: Record<string, unknown>;
}

export interface RunFinishedEvent extends AguiBaseEvent {
	type: "RUN_FINISHED";
	result?: string;
}

export interface RunErrorEvent extends AguiBaseEvent {
	type: "RUN_ERROR";
	error: string;
}

export interface StateDeltaEvent extends AguiBaseEvent {
	type: "STATE_DELTA";
	delta: Array<{
		op: "replace" | "add" | "remove";
		path: string;
		value?: unknown;
	}>;
}

export interface StepStartedEvent extends AguiBaseEvent {
	type: "STEP_STARTED";
	stepName: string;
}

export interface StepFinishedEvent extends AguiBaseEvent {
	type: "STEP_FINISHED";
	stepName: string;
}

export type AguiEvent =
	| RunStartedEvent
	| ToolCallStartEvent
	| ToolCallEndEvent
	| TextMessageStartEvent
	| TextMessageContentEvent
	| TextMessageEndEvent
	| StateSnapshotEvent
	| StateDeltaEvent
	| StepStartedEvent
	| StepFinishedEvent
	| RunFinishedEvent
	| RunErrorEvent;

/**
 * Serialize an AG-UI event to SSE wire format.
 * Output is: `data: <json>\n\n`
 */
export function formatSseEvent(event: AguiEvent): string {
	return `data: ${JSON.stringify(event)}\n\n`;
}
