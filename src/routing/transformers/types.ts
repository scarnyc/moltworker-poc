import type { Env } from "../../types";

/**
 * Normalized request body that the LLM proxy receives from OpenClaw.
 * OpenClaw always sends OpenAI-format requests; the Worker transforms
 * to the target provider's native format.
 */
export interface OpenAIRequestBody {
	model: string;
	messages: OpenAIMessage[];
	input?: unknown; // Responses API (string, array, or message objects)
	temperature?: number;
	max_tokens?: number;
	stream?: boolean;
	/** Anthropic extended thinking / OpenAI reasoning config */
	thinking?: unknown;
	/** OpenAI output configuration (structured outputs) */
	output_config?: unknown;
	/** Google Gemini / OpenAI reasoning effort */
	reasoning?: { effort?: string };
	/** Catch-all for other provider-specific extensions */
	[key: string]: unknown;
}

export interface OpenAIMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | OpenAIContentPart[] | null;
	name?: string;
	tool_call_id?: string;
	tool_calls?: Array<{
		id: string;
		type: string;
		function: { name: string; arguments: string };
	}>;
}

export interface OpenAIContentPart {
	type: "text" | "image_url";
	text?: string;
	image_url?: { url: string };
}

/**
 * Result of transforming a request for a specific provider.
 * Contains the provider-native request body, the target URL,
 * and the headers to send (including auth).
 */
export interface TransformedRequest {
	url: string;
	headers: Record<string, string>;
	body: string;
}

/**
 * Normalized response in OpenAI format. The LLM proxy always returns
 * OpenAI-format responses to OpenClaw regardless of the upstream provider.
 */
export interface NormalizedResponse {
	id: string;
	object: "chat.completion";
	created: number;
	model: string;
	choices: Array<{
		index: number;
		message: {
			role: "assistant";
			content: string | null;
			tool_calls?: Array<{
				id: string;
				type: "function";
				function: { name: string; arguments: string };
			}>;
		};
		finish_reason: string | null;
	}>;
	usage?: {
		prompt_tokens: number;
		completion_tokens: number;
		total_tokens: number;
		prompt_tokens_details?: {
			cached_tokens?: number;
		};
	};
}

/**
 * Transforms an OpenAI-format request to a provider-native format.
 * Each provider implements this to handle format differences.
 */
export interface RequestTransformer {
	/**
	 * Transform an OpenAI-format request body into a provider-native request.
	 * @param body - The OpenAI-format request body from OpenClaw
	 * @param env - Worker environment for credential injection
	 * @param gatewayBase - AI Gateway base URL (account + gateway ID)
	 * @param pathSuffix - The original path suffix (e.g., /v1/chat/completions)
	 * @returns The transformed request ready to send
	 */
	transformRequest(
		body: OpenAIRequestBody,
		env: Env,
		gatewayBase: string,
		pathSuffix: string,
	): TransformedRequest;
}

/**
 * Normalizes a provider-native response back to OpenAI format.
 * Each provider implements this to handle response differences.
 */
export interface ResponseNormalizer {
	/**
	 * Normalize a provider-native response to OpenAI format.
	 * Only called for non-streaming, non-OpenAI providers.
	 * @param responseBody - The parsed JSON response from the provider
	 * @returns Normalized OpenAI-format response
	 */
	normalizeResponse(responseBody: unknown): NormalizedResponse;

	/**
	 * Whether this provider's response needs normalization.
	 * OpenAI responses are already in the correct format.
	 */
	readonly needsNormalization: boolean;
}
