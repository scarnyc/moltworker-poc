/**
 * Gemini API error classification — distinguishes permanent from transient failures.
 *
 * Prevents silent model sunset: 404 errors are flagged as permanent configuration
 * errors requiring human intervention, not transient blips.
 */

import { filterCredentials } from "../security/credential-filter";

export interface GeminiApiError {
	readonly status: number;
	readonly message: string;
	/** true if this error will never resolve without a code/config change */
	readonly permanent: boolean;
}

/**
 * Build a classified error from a non-ok Gemini API response.
 * Sanitizes credentials from the error body before returning.
 */
export async function classifyGeminiError(
	response: Response,
	model: string,
): Promise<GeminiApiError> {
	const errorText = await response.text().catch(() => "");
	const safeBody = filterCredentials(errorText.slice(0, 200));

	switch (response.status) {
		case 404:
			return {
				status: 404,
				message: `Gemini model "${model}" not found (HTTP 404) — model may be deprecated. Update GEMINI_SUMMARIZATION_MODEL in src/routing/gemini-models.ts and redeploy. Details: ${safeBody}`,
				permanent: true,
			};
		case 401:
		case 403:
			return {
				status: response.status,
				message: `Gemini API auth failed (HTTP ${response.status}) — check GOOGLE_AI_KEY. Details: ${safeBody}`,
				permanent: true,
			};
		case 429:
			return {
				status: 429,
				message: `Gemini API rate limited (HTTP 429) — retry later. Details: ${safeBody}`,
				permanent: false,
			};
		default:
			return {
				status: response.status,
				message: `Gemini API error ${response.status}: ${safeBody}`,
				permanent: response.status >= 400 && response.status < 500,
			};
	}
}
