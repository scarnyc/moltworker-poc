/**
 * Prompt caching configuration per provider.
 *
 * Each provider handles caching differently:
 * - OpenAI: `prompt_cache_retention: "24h"` in request body (handled by openai transformer)
 * - Anthropic: `cache_control` on content blocks + beta header (handled by anthropic transformer)
 * - Google: Implicit caching (no code changes needed)
 *
 * This module provides a unified interface for cache header injection
 * and cache-hit detection from response headers/bodies.
 */

import type { ProviderName } from "./provider-config";

/**
 * Extra headers to inject for prompt caching, per provider.
 * These are added on top of the transformer's standard headers.
 */
export function getPromptCacheHeaders(provider: ProviderName): Record<string, string> {
	switch (provider) {
		case "anthropic":
			// The anthropic-beta header enables prompt caching
			// Already set by the transformer, but this is the canonical source
			return { "anthropic-beta": "prompt-caching-2024-07-31" };
		case "openai":
			// OpenAI caching is controlled via request body, not headers
			return {};
		case "google":
			// Google caching is implicit — no headers needed
			return {};
		default:
			return {};
	}
}

/**
 * Detect cache hit/miss from provider response.
 * Returns the number of cached tokens if available.
 */
export function detectCacheUsage(
	provider: ProviderName,
	responseBody: unknown,
): { cached: boolean; cachedTokens: number } {
	if (!responseBody || typeof responseBody !== "object") {
		return { cached: false, cachedTokens: 0 };
	}

	const body = responseBody as Record<string, unknown>;

	switch (provider) {
		case "openai": {
			// OpenAI includes cached_tokens in usage.prompt_tokens_details
			const usage = body.usage as Record<string, unknown> | undefined;
			const details = usage?.prompt_tokens_details as Record<string, unknown> | undefined;
			const cachedTokens = Number(details?.cached_tokens ?? 0);
			return { cached: cachedTokens > 0, cachedTokens };
		}
		case "anthropic": {
			// Anthropic includes cache_creation_input_tokens and cache_read_input_tokens in usage
			const usage = body.usage as Record<string, unknown> | undefined;
			const cacheRead = Number(usage?.cache_read_input_tokens ?? 0);
			const cacheCreation = Number(usage?.cache_creation_input_tokens ?? 0);
			const total = cacheRead + cacheCreation;
			return { cached: cacheRead > 0, cachedTokens: total };
		}
		case "google": {
			// Google includes cachedContentTokenCount in usageMetadata
			const meta = body.usageMetadata as Record<string, unknown> | undefined;
			const cachedTokens = Number(meta?.cachedContentTokenCount ?? 0);
			return { cached: cachedTokens > 0, cachedTokens };
		}
		default:
			return { cached: false, cachedTokens: 0 };
	}
}

/**
 * Summary of prompt cache configuration per provider.
 * Useful for audit logging and debugging.
 */
export function getCacheStrategy(provider: ProviderName): string {
	switch (provider) {
		case "openai":
			return "body:prompt_cache_retention=24h";
		case "anthropic":
			return "header:anthropic-beta+body:cache_control.ephemeral";
		case "google":
			return "implicit";
		default:
			return "none";
	}
}
