/**
 * Type-safe span attribute constants for custom OTel spans.
 * Prevents typo drift across handlers.
 */
export const SpanAttr = {
	// MCP tool execution
	TOOL_NAME: "mcp.tool.name",
	TOOL_POLICY_TIER: "mcp.tool.policy_tier",
	TOOL_DURATION_MS: "mcp.tool.duration_ms",
	TOOL_RESULT_BYTES: "mcp.tool.result_bytes",
	TOOL_IS_ERROR: "mcp.tool.is_error",
	TOOL_HITL_REQUIRED: "mcp.tool.hitl_required",
	TOOL_TIMEOUT_MS: "mcp.tool.timeout_ms",

	// LLM proxy
	LLM_PROVIDER: "llm.provider",
	LLM_MODEL: "llm.model",
	LLM_PATH: "llm.path",
	LLM_STREAM: "llm.stream",
	LLM_STREAM_ORIGINAL: "llm.stream_original",
	LLM_DURATION_MS: "llm.duration_ms",
	LLM_STATUS_CODE: "llm.status_code",

	// HITL confirmation
	HITL_CONFIRMATION_ID: "hitl.confirmation_id",
	HITL_STATUS: "hitl.status",
	HITL_TOOL_NAME: "hitl.tool_name",
	HITL_WAIT_DURATION_MS: "hitl.wait_duration_ms",
	HITL_POLL_COUNT: "hitl.poll_count",

	// Container lifecycle
	CONTAINER_SESSION_ID: "container.session_id",
	CONTAINER_SPAWN_DURATION_MS: "container.spawn_duration_ms",
	CONTAINER_ID: "container.id",

	// Correlation
	SESSION_ID: "session.id",
	REQUEST_ID: "request.id",
} as const;
