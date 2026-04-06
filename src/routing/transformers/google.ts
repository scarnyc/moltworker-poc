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
 * - Tool calling uses functionDeclarations / functionCall / functionResponse
 */

// --- Gemini-native types ---

interface GeminiContent {
	role: "user" | "model";
	parts: GeminiPart[];
}

interface GeminiPart {
	text?: string;
	functionCall?: { name: string; args: Record<string, unknown> };
	functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiFunctionDeclaration {
	name: string;
	description: string;
	parameters?: unknown;
}

interface GeminiRequestBody {
	contents: GeminiContent[];
	systemInstruction?: { parts: GeminiPart[] };
	generationConfig?: {
		temperature?: number;
		maxOutputTokens?: number;
		thinkingConfig?: { thinkingLevel: GeminiThinkingLevel };
	};
	tools?: Array<{ functionDeclarations: GeminiFunctionDeclaration[] }>;
	toolConfig?: {
		functionCallingConfig: {
			mode: "AUTO" | "ANY" | "NONE";
			allowedFunctionNames?: string[];
		};
	};
}

interface GeminiCandidate {
	content: {
		parts: GeminiPart[];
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
 * Safely parse JSON, returning null on failure.
 */
function tryParseJson(s: string): unknown {
	try {
		return JSON.parse(s);
	} catch {
		return null;
	}
}

/**
 * Convert OpenAI messages to Gemini contents format.
 * Extracts system messages into systemInstruction.
 * Handles tool_calls on assistant messages and tool role messages.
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

		// Assistant messages with tool_calls → model role with functionCall parts
		if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) {
			const parts: GeminiPart[] = [];
			const text = extractText(msg.content);
			if (text) parts.push({ text });
			for (const tc of msg.tool_calls) {
				let parsedArgs: Record<string, unknown> = {};
				try {
					parsedArgs = JSON.parse(tc.function.arguments);
				} catch {
					console.warn(
						`[google-transformer] Failed to parse tool_call arguments for ${tc.function.name}`,
					);
				}
				parts.push({ functionCall: { name: tc.function.name, args: parsedArgs } });
			}
			if (parts.length > 0) {
				contents.push({ role: "model", parts });
			}
			continue;
		}

		// Tool result messages → user role with functionResponse parts
		if (msg.role === "tool") {
			const text = extractText(msg.content);
			const raw = tryParseJson(text ?? "");
			const response: Record<string, unknown> =
				raw !== null && typeof raw === "object" && !Array.isArray(raw)
					? (raw as Record<string, unknown>)
					: { result: text ?? "" };

			const part: GeminiPart = {
				functionResponse: {
					name: msg.name ?? "unknown",
					response,
				},
			};

			// Merge into last user content if possible (Gemini requires role alternation)
			const lastContent = contents[contents.length - 1];
			if (lastContent && lastContent.role === "user") {
				lastContent.parts.push(part);
			} else {
				contents.push({ role: "user", parts: [part] });
			}
			continue;
		}

		// Map roles: assistant → model, everything else → user
		const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";
		const text = extractText(msg.content);
		if (text === null) continue;

		// Merge consecutive same-role messages (Gemini requires alternation)
		const lastContent = contents[contents.length - 1];
		if (lastContent && lastContent.role === role) {
			lastContent.parts.push({ text });
		} else {
			contents.push({ role, parts: [{ text }] });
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

		// Map OpenAI tools to Gemini functionDeclarations
		if (body.tools && Array.isArray(body.tools)) {
			const functionDeclarations: GeminiFunctionDeclaration[] = (
				body.tools as Record<string, unknown>[]
			)
				.filter((t) => t.type === "function" && t.function)
				.map((t) => {
					const fn = t.function as Record<string, unknown>;
					return {
						name: typeof fn.name === "string" ? fn.name : "",
						description: typeof fn.description === "string" ? fn.description : "",
						parameters: fn.parameters,
					};
				})
				.filter((d) => d.name.length > 0);

			if (functionDeclarations.length > 0) {
				geminiBody.tools = [{ functionDeclarations }];
			}
		}

		// Map OpenAI tool_choice to Gemini toolConfig
		if (body.tool_choice !== undefined && geminiBody.tools) {
			if (body.tool_choice === "auto") {
				geminiBody.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
			} else if (body.tool_choice === "none") {
				geminiBody.tools = undefined;
				geminiBody.toolConfig = undefined;
			} else if (body.tool_choice === "required") {
				geminiBody.toolConfig = { functionCallingConfig: { mode: "ANY" } };
			} else if (typeof body.tool_choice === "object" && body.tool_choice !== null) {
				const tc = body.tool_choice as Record<string, unknown>;
				const fn = tc.function as Record<string, unknown> | undefined;
				if (fn?.name && typeof fn.name === "string") {
					geminiBody.toolConfig = {
						functionCallingConfig: {
							mode: "ANY",
							allowedFunctionNames: [fn.name],
						},
					};
				}
			}
		}

		// Google AI Studio: auth via query param, model in URL path
		// Strip namespace prefix (e.g., "moltworker/gemini-..." → "gemini-...")
		const rawModel = body.model;
		const slashIdx = rawModel.lastIndexOf("/");
		const model = slashIdx >= 0 ? rawModel.slice(slashIdx + 1) : rawModel;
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
		const parts = firstCandidate?.content?.parts ?? [];

		const textContent = parts
			.filter((p): p is GeminiPart & { text: string } => typeof p.text === "string")
			.map((p) => p.text)
			.join("");

		// Extract functionCall parts → OpenAI tool_calls format
		const functionCalls = parts
			.filter(
				(p): p is GeminiPart & { functionCall: { name: string; args: Record<string, unknown> } } =>
					p.functionCall !== undefined && typeof p.functionCall.name === "string",
			)
			.map((p) => ({
				id: `call_${crypto.randomUUID()}`,
				type: "function" as const,
				function: {
					name: p.functionCall.name,
					arguments: JSON.stringify(p.functionCall.args ?? {}),
				},
			}));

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
						...(functionCalls.length > 0 ? { tool_calls: functionCalls } : {}),
					},
					// Gemini uses "STOP" for both text and function calls — discriminate by presence
					finish_reason:
						functionCalls.length > 0 ? "tool_calls" : mapFinishReason(firstCandidate?.finishReason),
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
