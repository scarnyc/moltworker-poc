import type { Env } from "../../types";
import type {
	NormalizedResponse,
	OpenAIRequestBody,
	RequestTransformer,
	ResponseNormalizer,
	TransformedRequest,
} from "./types";

/**
 * OpenAI transformer — identity passthrough with prompt cache retention.
 *
 * OpenClaw already sends OpenAI-format requests, so no body transformation
 * is needed. We only add prompt_cache_retention for cost savings.
 */
export const openaiTransformer: RequestTransformer & ResponseNormalizer = {
	needsNormalization: false,

	transformRequest(
		body: OpenAIRequestBody,
		env: Env,
		gatewayBase: string,
		pathSuffix: string,
	): TransformedRequest {
		// Strip /v1 prefix — AI Gateway convention is /openai/{endpoint}
		// e.g., /v1/chat/completions → /chat/completions, /v1/responses → /responses
		// Ref: https://developers.cloudflare.com/ai-gateway/usage/providers/openai/
		const gatewayPath = pathSuffix.replace(/^\/v1/, "");

		// Identity passthrough — just add prompt cache retention.
		// reasoning (e.g., { effort: "low" }) and thinking pass through via spread.
		const transformedBody = {
			...body,
			// OpenAI prompt caching: retain cached prefixes for 24 hours
			// This reduces costs for repeated system prompts / tool definitions
			prompt_cache_retention: "24h",
		};

		return {
			url: `${gatewayBase}/openai${gatewayPath}`,
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${env.OPENAI_API_KEY}`,
				"cf-aig-authorization": `Bearer ${env.CF_AIG_TOKEN}`,
			},
			body: JSON.stringify(transformedBody),
		};
	},

	normalizeResponse(responseBody: unknown): NormalizedResponse {
		// OpenAI responses are already in the correct format
		return responseBody as NormalizedResponse;
	},
};
