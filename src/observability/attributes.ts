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
	LLM_CACHE_HIT: "llm.cache_hit",
	LLM_CACHED_TOKENS: "llm.cached_tokens",
	LLM_PROMPT_TOKENS: "llm.prompt_tokens",
	LLM_COMPLETION_TOKENS: "llm.completion_tokens",
	LLM_DURATION_MS: "llm.duration_ms",
	LLM_STATUS_CODE: "llm.status_code",
	LLM_GUARDRAILS_BLOCKED: "llm.guardrails_blocked",

	// HITL confirmation
	HITL_CONFIRMATION_ID: "hitl.confirmation_id",
	HITL_STATUS: "hitl.status",
	HITL_TOOL_NAME: "hitl.tool_name",
	HITL_WAIT_DURATION_MS: "hitl.wait_duration_ms",
	HITL_DEFERRED_EXECUTION: "hitl.deferred_execution",
	HITL_POLL_COUNT: "hitl.poll_count",

	// Container lifecycle
	CONTAINER_SESSION_ID: "container.session_id",
	CONTAINER_SPAWN_DURATION_MS: "container.spawn_duration_ms",
	CONTAINER_ID: "container.id",

	// Correlation
	SESSION_ID: "session.id",
	REQUEST_ID: "request.id",
	CF_RAY_ID: "cf.ray_id",
} as const;
