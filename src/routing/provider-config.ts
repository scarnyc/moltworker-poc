import { z } from "zod";

/**
 * Provider configuration — frozen at startup (Invariant #6).
 *
 * Maps model names to provider backends. OpenClaw sends model names
 * in the request body; the Worker uses this map to route to the
 * correct AI Gateway provider endpoint.
 */

export type ProviderName = "openai" | "anthropic" | "google";

export interface ProviderDefinition {
	readonly name: ProviderName;
	/** AI Gateway path segment (e.g., "openai", "anthropic", "google-ai-studio") */
	readonly gatewaySegment: string;
	/** Auth header name (Authorization for OpenAI, x-api-key for Anthropic, query param for Google) */
	readonly authStyle: "bearer" | "x-api-key" | "query-param";
	/** Environment variable key for the API key */
	readonly envKey: "OPENAI_API_KEY" | "ANTHROPIC_API_KEY" | "GOOGLE_AI_KEY";
	/** Extra headers required by the provider */
	readonly extraHeaders?: Readonly<Record<string, string>>;
}

/** Zod schema for validating model names from request bodies */
export const ModelNameSchema = z.string().min(1).max(128);

/**
 * Provider definitions — one per supported LLM provider.
 * Frozen at startup to enforce Invariant #6.
 */
export const PROVIDERS: Readonly<Record<ProviderName, ProviderDefinition>> = Object.freeze({
	openai: Object.freeze({
		name: "openai" as const,
		gatewaySegment: "openai",
		authStyle: "bearer" as const,
		envKey: "OPENAI_API_KEY" as const,
	}),
	anthropic: Object.freeze({
		name: "anthropic" as const,
		gatewaySegment: "anthropic",
		authStyle: "x-api-key" as const,
		envKey: "ANTHROPIC_API_KEY" as const,
		extraHeaders: Object.freeze({
			"anthropic-version": "2023-06-01",
		}),
	}),
	google: Object.freeze({
		name: "google" as const,
		gatewaySegment: "google-ai-studio",
		authStyle: "query-param" as const,
		envKey: "GOOGLE_AI_KEY" as const,
	}),
});

/**
 * Model-to-provider mapping. Models are matched by prefix.
 * Order matters: first match wins. More specific prefixes first.
 *
 * Frozen at startup (Invariant #6).
 */
export const MODEL_PREFIX_MAP: ReadonlyArray<Readonly<{ prefix: string; provider: ProviderName }>> =
	Object.freeze([
		// OpenAI models
		Object.freeze({ prefix: "gpt-", provider: "openai" as const }),
		Object.freeze({ prefix: "o1", provider: "openai" as const }),
		Object.freeze({ prefix: "o3", provider: "openai" as const }),
		Object.freeze({ prefix: "o4", provider: "openai" as const }),
		Object.freeze({ prefix: "chatgpt-", provider: "openai" as const }),
		// Anthropic models
		Object.freeze({ prefix: "claude-", provider: "anthropic" as const }),
		// Google models
		Object.freeze({ prefix: "gemini-", provider: "google" as const }),
	]);

/**
 * Resolve a model name to its provider.
 * Returns undefined for unknown models — caller decides whether to fall back to OpenAI.
 */
export function resolveProvider(model: string): ProviderDefinition | undefined {
	const lowerModel = model.toLowerCase();
	// Strip namespace prefix (e.g., "moltworker/gemini-..." → "gemini-...")
	const slashIdx = lowerModel.lastIndexOf("/");
	const bareModel = slashIdx >= 0 ? lowerModel.slice(slashIdx + 1) : lowerModel;
	for (const entry of MODEL_PREFIX_MAP) {
		if (bareModel.startsWith(entry.prefix)) {
			return PROVIDERS[entry.provider];
		}
	}
	return undefined;
}

/**
 * Resolve a model name to its provider, defaulting to OpenAI for unknown models.
 * This is the safe default — OpenClaw historically sends OpenAI-format requests.
 */
export function resolveProviderOrDefault(model: string): ProviderDefinition {
	return resolveProvider(model) ?? PROVIDERS.openai;
}
