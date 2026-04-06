import { describe, expect, it } from "vitest";
import { ALLOWED_LLM_PATHS } from "../../src/handlers/llm-proxy";

describe("Anthropic passthrough", () => {
	it("includes /v1/messages in allowed LLM paths", () => {
		expect(ALLOWED_LLM_PATHS.has("/v1/messages")).toBe(true);
	});

	it("still includes all original OpenAI paths", () => {
		expect(ALLOWED_LLM_PATHS.has("/v1/chat/completions")).toBe(true);
		expect(ALLOWED_LLM_PATHS.has("/chat/completions")).toBe(true);
		expect(ALLOWED_LLM_PATHS.has("/v1/responses")).toBe(true);
		expect(ALLOWED_LLM_PATHS.has("/responses")).toBe(true);
		expect(ALLOWED_LLM_PATHS.has("/v1/embeddings")).toBe(true);
		expect(ALLOWED_LLM_PATHS.has("/v1/models")).toBe(true);
	});

	it("blocks unknown paths", () => {
		expect(ALLOWED_LLM_PATHS.has("/v1/images/generations")).toBe(false);
		expect(ALLOWED_LLM_PATHS.has("/admin")).toBe(false);
		expect(ALLOWED_LLM_PATHS.has("/../secret")).toBe(false);
	});
});
