import { describe, expect, it } from "vitest";
import {
	MODEL_PREFIX_MAP,
	PROVIDERS,
	resolveProvider,
	resolveProviderOrDefault,
} from "../../src/routing/provider-config";

describe("Provider Config", () => {
	describe("PROVIDERS", () => {
		it("defines openai provider with correct gateway segment", () => {
			expect(PROVIDERS.openai.name).toBe("openai");
			expect(PROVIDERS.openai.gatewaySegment).toBe("openai");
			expect(PROVIDERS.openai.authStyle).toBe("bearer");
			expect(PROVIDERS.openai.envKey).toBe("OPENAI_API_KEY");
		});

		it("defines anthropic provider with correct gateway segment", () => {
			expect(PROVIDERS.anthropic.name).toBe("anthropic");
			expect(PROVIDERS.anthropic.gatewaySegment).toBe("anthropic");
			expect(PROVIDERS.anthropic.authStyle).toBe("x-api-key");
			expect(PROVIDERS.anthropic.envKey).toBe("ANTHROPIC_API_KEY");
		});

		it("defines google provider with query-param auth", () => {
			expect(PROVIDERS.google.name).toBe("google");
			expect(PROVIDERS.google.gatewaySegment).toBe("google-ai-studio");
			expect(PROVIDERS.google.authStyle).toBe("query-param");
			expect(PROVIDERS.google.envKey).toBe("GOOGLE_AI_KEY");
		});

		it("anthropic provider has required extra headers", () => {
			expect(PROVIDERS.anthropic.extraHeaders).toBeDefined();
			expect(PROVIDERS.anthropic.extraHeaders?.["anthropic-version"]).toBe("2023-06-01");
		});

		it("PROVIDERS is frozen (Invariant #6)", () => {
			expect(Object.isFrozen(PROVIDERS)).toBe(true);
		});

		it("individual provider definitions are frozen", () => {
			expect(Object.isFrozen(PROVIDERS.openai)).toBe(true);
			expect(Object.isFrozen(PROVIDERS.anthropic)).toBe(true);
			expect(Object.isFrozen(PROVIDERS.google)).toBe(true);
		});
	});

	describe("MODEL_PREFIX_MAP", () => {
		it("is frozen (Invariant #6)", () => {
			expect(Object.isFrozen(MODEL_PREFIX_MAP)).toBe(true);
		});

		it("each entry is frozen", () => {
			for (const entry of MODEL_PREFIX_MAP) {
				expect(Object.isFrozen(entry)).toBe(true);
			}
		});

		it("contains entries for all three providers", () => {
			const providers = new Set(MODEL_PREFIX_MAP.map((e) => e.provider));
			expect(providers.has("openai")).toBe(true);
			expect(providers.has("anthropic")).toBe(true);
			expect(providers.has("google")).toBe(true);
		});
	});

	describe("resolveProvider", () => {
		it("maps gpt-5.4 to openai", () => {
			const result = resolveProvider("gpt-5.4");
			expect(result?.name).toBe("openai");
		});

		it("maps gpt-4.5-preview to openai", () => {
			const result = resolveProvider("gpt-4.5-preview");
			expect(result?.name).toBe("openai");
		});

		it("maps claude-opus-4-6 to anthropic", () => {
			const result = resolveProvider("claude-opus-4-6");
			expect(result?.name).toBe("anthropic");
		});

		it("maps claude-sonnet-4-20250514 to anthropic", () => {
			const result = resolveProvider("claude-sonnet-4-20250514");
			expect(result?.name).toBe("anthropic");
		});

		it("maps gemini-3.1-flash-lite to google", () => {
			const result = resolveProvider("gemini-3.1-flash-lite");
			expect(result?.name).toBe("google");
		});

		it("maps gemini-2.5-flash to google", () => {
			const result = resolveProvider("gemini-2.5-flash");
			expect(result?.name).toBe("google");
		});

		it("maps o1-preview to openai", () => {
			const result = resolveProvider("o1-preview");
			expect(result?.name).toBe("openai");
		});

		it("maps o3-mini to openai", () => {
			const result = resolveProvider("o3-mini");
			expect(result?.name).toBe("openai");
		});

		it("maps o4-mini to openai", () => {
			const result = resolveProvider("o4-mini");
			expect(result?.name).toBe("openai");
		});

		it("maps chatgpt-4o to openai", () => {
			const result = resolveProvider("chatgpt-4o");
			expect(result?.name).toBe("openai");
		});

		it("strips namespace prefix and resolves moltworker/gemini to google", () => {
			const result = resolveProvider("moltworker/gemini-3.1-flash-lite-preview");
			expect(result?.name).toBe("google");
		});

		it("strips namespace prefix and resolves moltworker/claude to anthropic", () => {
			const result = resolveProvider("moltworker/claude-haiku-4-5");
			expect(result?.name).toBe("anthropic");
		});

		it("strips namespace prefix and resolves moltworker/gpt to openai", () => {
			const result = resolveProvider("moltworker/gpt-5.4-mini");
			expect(result?.name).toBe("openai");
		});

		it("handles deeply nested namespace prefixes", () => {
			const result = resolveProvider("org/team/gemini-2.0-flash");
			expect(result?.name).toBe("google");
		});

		it("returns undefined for namespaced unknown models", () => {
			const result = resolveProvider("moltworker/llama-3-70b");
			expect(result).toBeUndefined();
		});

		it("returns undefined for unknown models", () => {
			const result = resolveProvider("llama-3-70b");
			expect(result).toBeUndefined();
		});

		it("is case-insensitive", () => {
			expect(resolveProvider("GPT-5.4")?.name).toBe("openai");
			expect(resolveProvider("Claude-Opus-4-6")?.name).toBe("anthropic");
			expect(resolveProvider("Gemini-2.0-Flash")?.name).toBe("google");
		});
	});

	describe("resolveProviderOrDefault", () => {
		it("returns resolved provider for known models", () => {
			expect(resolveProviderOrDefault("claude-opus-4-6").name).toBe("anthropic");
		});

		it("defaults to openai for unknown models", () => {
			const result = resolveProviderOrDefault("llama-3-70b");
			expect(result.name).toBe("openai");
		});

		it("defaults to openai for empty string", () => {
			const result = resolveProviderOrDefault("");
			expect(result.name).toBe("openai");
		});
	});
});
