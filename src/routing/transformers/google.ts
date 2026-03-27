import type { Env } from "../../types";
import type {
	NormalizedResponse,
	OpenAIContentPart,
	OpenAIMessage,
	OpenAIRequestBody,
	RequestTransformer,
	ResponseNormalizer,
	TransformedRequest,
} from "./types";

/**
 * Google AI Studio (Gemini) transformer — converts OpenAI format to/from
 * Gemini's generateContent API.
 *
 * Key differences:
 * - Uses "contents" array instead of "messages"
 * - Roles: "user" and "model" (not "assistant")
 * - System instruction is a top-level field
 * - Auth via query parameter (key=), not header
 * - Prompt caching is implicit (no code changes needed)
 */

// --- Gemini-native types ---

interface GeminiContent {
	role: "user" | "model";
	parts: GeminiPart[];
}

interface GeminiPart {
	text: string;
}

interface GeminiRequestBody {
	contents: GeminiContent[];
	systemInstruction?: { parts: GeminiPart[] };
	generationConfig?: {
		temperature?: number;
		maxOutputTokens?: number;
		thinkingConfig?: { thinkingLevel: GeminiThinkingLevel };
	};
}

interface GeminiCandidate {
	content: {
		parts: Array<{ text: string }>;
		role: string;
	};
	finishReason: string;
}

interface GeminiResponseBody {
	candidates: GeminiCandidate[];
	usageMetadata?: {
		promptTokenCount: number;
		candidatesTokenCount: number;
		totalTokenCount: number;
		cachedContentTokenCount?: number;
	};
	modelVersion?: string;
}

// --- Transformer ---

type GeminiThinkingLevel = "minimal" | "low" | "medium" | "high";

/**
 * Map OpenAI reasoning effort levels to Gemini thinkingLevel.
 */
function mapReasoningEffort(effort: string): GeminiThinkingLevel {
	switch (effort) {
		case "none":
		case "minimal":
			return "minimal";
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
		case "xhigh":
		case "max":
			return "high";
		default:
			return "medium";
	}
}

/**
 * Convert OpenAI messages to Gemini contents format.
 * Extracts system messages into systemInstruction.
 */
function convertToGeminiContents(messages: OpenAIMessage[]): {
	systemInstruction: { parts: GeminiPart[] } | undefined;
	contents: GeminiContent[];
} {
	const systemParts: string[] = [];
	const contents: GeminiContent[] = [];

	for (const msg of messages) {
		if (msg.role === "system") {
			const text = extractText(msg.content);
			if (text) systemParts.push(text);
			continue;
		}

		// Map roles: assistant → model, everything else → user
		const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";
		const text = extractText(msg.content);
		if (text === null) continue;

		const content = msg.role === "tool" ? `[Tool result: ${msg.name ?? "unknown"}]\n${text}` : text;

		// Merge consecutive same-role messages (Gemini requires alternation)
		const lastContent = contents[contents.length - 1];
		if (lastContent && lastContent.role === role) {
			lastContent.parts.push({ text: content });
		} else {
			contents.push({ role, parts: [{ text: content }] });
		}
	}

	const systemInstruction =
		systemParts.length > 0 ? { parts: [{ text: systemParts.join("\n\n") }] } : undefined;

	return { systemInstruction, contents };
}

function extractText(content: string | OpenAIContentPart[] | null): string | null {
	if (content === null) return null;
	if (typeof content === "string") return content;
	const textParts = content.filter((p) => p.type === "text" && p.text).map((p) => p.text as string);
	return textParts.length > 0 ? textParts.join("\n") : null;
}

/**
 * Map Gemini finishReason to OpenAI finish_reason.
 */
function mapFinishReason(reason: string | undefined): string | null {
	if (!reason) return null;
	switch (reason) {
		case "STOP":
			return "stop";
		case "MAX_TOKENS":
			return "length";
		case "SAFETY":
			return "content_filter";
		case "RECITATION":
			return "content_filter";
		default:
			return reason.toLowerCase();
	}
}

export const googleTransformer: RequestTransformer & ResponseNormalizer = {
	needsNormalization: true,

	transformRequest(
		body: OpenAIRequestBody,
		env: Env,
		gatewayBase: string,
		_pathSuffix: string,
	): TransformedRequest {
		const { systemInstruction, contents } = convertToGeminiContents(body.messages);

		const geminiBody: GeminiRequestBody = { contents };

		if (systemInstruction) {
			geminiBody.systemInstruction = systemInstruction;
		}

		// Map OpenAI generation params to Gemini generationConfig
		const generationConfig: GeminiRequestBody["generationConfig"] = {};
		if (body.temperature !== undefined) {
			generationConfig.temperature = body.temperature;
		}
		if (body.max_tokens !== undefined) {
			generationConfig.maxOutputTokens = body.max_tokens;
		}
		// Map reasoning.effort → Gemini thinkingConfig (validate shape at trust boundary)
		const reasoning = body.reasoning;
		if (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning)) {
			const effort = (reasoning as Record<string, unknown>).effort;
			if (typeof effort === "string") {
				generationConfig.thinkingConfig = {
					thinkingLevel: mapReasoningEffort(effort),
				};
			}
		}

		if (Object.keys(generationConfig).length > 0) {
			geminiBody.generationConfig = generationConfig;
		}

		// Google AI Studio: auth via query param, model in URL path
		const model = body.model;
		const url = `${gatewayBase}/google-ai-studio/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${env.GOOGLE_AI_KEY}`;

		return {
			url,
			headers: {
				"Content-Type": "application/json",
				"cf-aig-authorization": `Bearer ${env.CF_AIG_TOKEN}`,
			},
			body: JSON.stringify(geminiBody),
		};
	},

	normalizeResponse(responseBody: unknown): NormalizedResponse {
		if (!responseBody || typeof responseBody !== "object") {
			throw new Error("Unexpected Gemini response: not an object");
		}
		const resp = responseBody as GeminiResponseBody;

		const firstCandidate = resp.candidates?.[0];
		const textContent = firstCandidate?.content?.parts
			?.filter((p) => p.text)
			.map((p) => p.text)
			.join("");

		const promptTokens = resp.usageMetadata?.promptTokenCount ?? 0;
		const completionTokens = resp.usageMetadata?.candidatesTokenCount ?? 0;
		const cachedTokens = resp.usageMetadata?.cachedContentTokenCount ?? 0;

		return {
			id: `gemini-${crypto.randomUUID()}`,
			object: "chat.completion",
			created: Math.floor(Date.now() / 1000),
			model: resp.modelVersion ?? "gemini",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: textContent || null,
					},
					finish_reason: mapFinishReason(firstCandidate?.finishReason),
				},
			],
			usage: {
				prompt_tokens: promptTokens,
				completion_tokens: completionTokens,
				total_tokens: resp.usageMetadata?.totalTokenCount ?? promptTokens + completionTokens,
				prompt_tokens_details:
					cachedTokens > 0
						? {
								cached_tokens: cachedTokens,
							}
						: undefined,
			},
		};
	},
};
